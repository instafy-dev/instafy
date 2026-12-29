import AppKit
import ApplicationServices

// One process per grant. Only the local chooser sees the app list. No request
// accepts a path, Accessibility attribute, native action name or coordinates.
private typealias Object = [String: Any]

private struct Request: Decodable {
    let op: String
    let pid: pid_t?
    let index: Int?
    let action: String?
    let text: String?
}

private enum Failure: String, Error {
    case invalid_request, accessibility_required, test_failed, already_bound, not_bound
    case app_unavailable, window_unavailable, stale_snapshot, unsupported_action, action_failed
}

// Bundle IDs alone can be claimed by other apps. Keep this first set on the
// sealed system volume, and check eligibility both in the picker and at use.
private let systemApps = [
    "com.apple.calculator": "Calculator",
    "com.apple.TextEdit": "TextEdit",
    "com.apple.Preview": "Preview",
    "com.apple.Stickies": "Stickies",
    "com.apple.freeform": "Freeform",
    "com.apple.Dictionary": "Dictionary",
]

private func eligibleName(_ app: NSRunningApplication) -> String? {
    guard app.activationPolicy == .regular, app.isFinishedLaunching, !app.isTerminated,
          app.processIdentifier > 1, app.processIdentifier != getppid(),
          let id = app.bundleIdentifier, let name = systemApps[id],
          app.bundleURL?.path == "/System/Applications/\(name).app" else { return nil }
    return app.localizedName ?? name
}

private func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var result: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, key as CFString, &result) == .success else { return nil }
    return result
}

private func asElement(_ value: CFTypeRef?) -> AXUIElement? {
    guard let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
}

private func belongsTo(_ element: AXUIElement, _ pid: pid_t) -> Bool {
    var actual: pid_t = 0
    return AXUIElementGetPid(element, &actual) == .success && actual == pid
}

private func currentWindow(_ app: AXUIElement) -> AXUIElement? {
    asElement(attribute(app, kAXFocusedWindowAttribute)) ?? asElement(attribute(app, kAXMainWindowAttribute))
}

// Skip the whole control (and its descendants) instead of exposing part of a
// possible secret or giving the agent a way to overwrite it.
private let sensitive = try! NSRegularExpression(
    pattern: #"(?i)password|passwort|passphrase|passcode|secret|token|keychain|securetext|private[ _-]?key|api[ _-]?key|bearer\s|one[ -]?time|verification code|authenticator|\b(otp|pin|cvv|cvc)\b|[•●]{3,}|[A-Za-z0-9_+/=-]{24,}|(?:\d[ -]?){13,19}|(?:sk[-_]|gh[pousr]_|AKIA|ASIA|eyJ)[\w.-]{8,}"#
)

private func protectedText(_ text: String) -> Bool {
    let range = NSRange(location: 0, length: text.utf16.count)
    return sensitive.firstMatch(in: text, range: range) != nil
}

private struct Control {
    let element: AXUIElement
    let role: String
    let subrole: String?
    let identifier: String?
    let label: String?
    let value: String?
    let truncated: Bool
    let actions: [String: String]

    func description(index: Int) -> Object {
        var result: Object = ["index": index, "role": role, "actions": actions.keys.sorted()]
        result["label"] = label
        result["value"] = value
        if truncated { result["truncated"] = true }
        return result
    }

    func matches(_ other: Control) -> Bool {
        role == other.role && subrole == other.subrole && identifier == other.identifier &&
            label == other.label && truncated == other.truncated && value == other.value &&
            (value ?? "").utf8.elementsEqual((other.value ?? "").utf8)
    }
}

private let metadata = [
    kAXRoleAttribute, kAXSubroleAttribute, kAXWindowAttribute, kAXTopLevelUIElementAttribute,
    kAXTitleAttribute, kAXDescriptionAttribute, kAXPlaceholderValueAttribute, kAXIdentifierAttribute,
    "AXProtectedContent", kAXEnabledAttribute, kAXNumberOfCharactersAttribute,
]
private let editableRoles = [kAXTextAreaRole, kAXTextFieldRole]
private let valueRoles = editableRoles + [
    kAXStaticTextRole, kAXCheckBoxRole, kAXRadioButtonRole, kAXSliderRole, kAXIncrementorRole,
    kAXScrollBarRole, kAXPopUpButtonRole,
]

private func availableActions(_ element: AXUIElement, role: String, labelled: Bool, canReplace: Bool) -> [String: String] {
    // The approval must identify the button or actual direction of motion.
    if role == kAXScrollBarRole,
       attribute(element, kAXOrientationAttribute) as? String != kAXVerticalOrientationValue { return [:] }
    var actions: [String: String] = [:]
    var raw: CFArray?
    if AXUIElementCopyActionNames(element, &raw) == .success, let names = raw as? [String] {
        for name in names.prefix(64) {
            switch name {
            case kAXPressAction where labelled: actions["press"] = name
            case kAXIncrementAction: actions[role == kAXScrollBarRole ? "scroll_down" : "increment"] = name
            case kAXDecrementAction: actions[role == kAXScrollBarRole ? "scroll_up" : "decrement"] = name
            case "AXScrollUpByPage": actions["scroll_up"] = name
            case "AXScrollDownByPage": actions["scroll_down"] = name
            default: break
            }
        }
    }
    var settable = DarwinBoolean(false)
    if canReplace, AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable) == .success,
       settable.boolValue { actions["set_value"] = kAXValueAttribute }
    return actions
}

private final class Binding {
    let app: NSRunningApplication
    let name: String
    let application: AXUIElement
    let window: AXUIElement
    private let document: String?
    private var controls: [Control] = []
    private var lastTitle: String?

    init(pid: pid_t) throws {
        guard let app = NSRunningApplication(processIdentifier: pid), let name = eligibleName(app)
        else { throw Failure.app_unavailable }
        let application = AXUIElementCreateApplication(pid)
        guard let window = currentWindow(application), belongsTo(window, pid),
              attribute(window, kAXRoleAttribute) as? String == kAXWindowRole
        else { throw Failure.window_unavailable }
        self.app = app
        self.name = name
        self.application = application
        self.window = window
        // A tab switch can change the document within the same AXWindow.
        // Never send the document URL across the process boundary.
        document = attribute(window, kAXDocumentAttribute) as? String
    }

    func validate() throws -> String {
        guard let live = NSRunningApplication(processIdentifier: app.processIdentifier),
              live.isEqual(app), eligibleName(live) == name else { throw Failure.app_unavailable }
        guard let current = currentWindow(application), CFEqual(current, window),
              belongsTo(current, app.processIdentifier),
              attribute(current, kAXDocumentAttribute) as? String == document,
              attribute(current, kAXMinimizedAttribute) as? Bool != true,
              attribute(current, kAXModalAttribute) as? Bool != true,
              let title = attribute(current, kAXTitleAttribute) as? String,
              title.utf16.count <= 256, !protectedText(title) else { throw Failure.window_unavailable }
        return title
    }

    private func inspect(_ element: AXUIElement) -> Control? {
        var raw: CFArray?
        guard belongsTo(element, app.processIdentifier),
              AXUIElementCopyMultipleAttributeValues(element, metadata as CFArray, [], &raw) == .success,
              let attributes = raw as? [CFTypeRef], attributes.count == metadata.count
        else { return nil }
        let fields = Dictionary(uniqueKeysWithValues: zip(metadata, attributes))
        guard let role = fields[kAXRoleAttribute] as? String, role.utf16.count <= 64,
              ![kAXWindowRole, kAXSheetRole, "AXWebArea", "AXSecureTextField"].contains(role),
              let owner = asElement(fields[kAXWindowAttribute]), CFEqual(owner, window),
              fields["AXProtectedContent"] as? Bool != true else { return nil }
        if let top = asElement(fields[kAXTopLevelUIElementAttribute]), !CFEqual(top, window) { return nil }
        let subrole = fields[kAXSubroleAttribute] as? String
        if let subrole, [kAXSecureTextFieldSubrole, kAXCloseButtonSubrole, kAXZoomButtonSubrole,
                        kAXMinimizeButtonSubrole, kAXFullScreenButtonSubrole].contains(subrole) { return nil }
        let identifier = fields[kAXIdentifierAttribute] as? String
        let labels = [kAXTitleAttribute, kAXDescriptionAttribute, kAXPlaceholderValueAttribute]
            .compactMap { fields[$0] as? String }.filter { !$0.isEmpty }
        // SwiftUI identifiers often contain long class names, including on the
        // container of Calculator's keypad. The identifier stays private and
        // is used only for revalidation and to recognize credential fields.
        if let identifier, identifier.utf16.count > 512 ||
            identifier.range(of: #"(?i)password|passphrase|passcode|secret|token|keychain|securetext|otp|api.?key"#,
                             options: .regularExpression) != nil { return nil }
        for field in labels + [subrole].compactMap({ $0 }) {
            guard field.utf16.count <= 512, !protectedText(field) else { return nil }
        }

        // Only read AXValue after ruling out secure fields. Do not fetch a
        // large document just to show a prefix or allow a blind replacement.
        let count = fields[kAXNumberOfCharactersAttribute] as? Int
        var truncated = (count ?? 0) > 512
        var value: String?
        if valueRoles.contains(role), !truncated, let rawValue = attribute(element, kAXValueAttribute) {
            let text = rawValue as? String ?? (rawValue as? NSNumber)?.stringValue
            if let text {
                if text.utf16.count > 512 || (count != nil && count != text.utf16.count) {
                    truncated = true
                } else {
                    guard !protectedText(text) else { return nil }
                    value = text
                }
            }
        }
        let canReplace = editableRoles.contains(role) && !truncated && value != nil
        let actions = fields[kAXEnabledAttribute] as? Bool == false ? [:] :
            availableActions(element, role: role, labelled: !labels.isEmpty, canReplace: canReplace)
        return Control(element: element, role: role, subrole: subrole, identifier: identifier,
                       label: labels.first, value: value, truncated: truncated, actions: actions)
    }

    func discard() {
        controls.removeAll()
        lastTitle = nil
    }

    func snapshot() throws -> Object {
        let title = try validate()
        let deadline = DispatchTime.now() + .seconds(3)
        var pending: [(AXUIElement, Int)] = [(window, 0)]
        var found: [Control] = []
        var truncated = false
        var cursor = 0
        var characters = 0
        while cursor < pending.count {
            guard DispatchTime.now() < deadline, found.count < 128, characters < 16384
            else { truncated = true; break }
            let (element, depth) = pending[cursor]
            cursor += 1
            if depth > 0 {
                guard let control = inspect(element) else { continue }
                if control.label != nil || control.value != nil || !control.actions.isEmpty || control.truncated {
                    found.append(control)
                    characters += (control.label?.utf16.count ?? 0) + (control.value?.utf16.count ?? 0)
                    truncated = truncated || control.truncated
                }
            }
            guard depth < 12, pending.count < 256 else { truncated = true; continue }
            var raw: CFArray?
            let limit = min(64, 256 - pending.count)
            if AXUIElementCopyAttributeValues(element, kAXChildrenAttribute as CFString, 0, limit + 1, &raw) == .success,
               let children = raw as? [CFTypeRef] {
                if children.count > limit { truncated = true }
                pending += children.prefix(limit).compactMap(asElement).map { ($0, depth + 1) }
            }
        }
        guard try validate() == title else { throw Failure.window_unavailable }
        controls = found
        lastTitle = title
        return ["ok": true, "app": name, "window": title, "truncated": truncated,
                "elements": found.enumerated().map { $1.description(index: $0 + 1) }]
    }

    func act(_ request: Request) throws -> Object {
        defer { discard() }
        guard let index = request.index, index > 0, index <= controls.count, let action = request.action
        else { throw Failure.stale_snapshot }
        let control = controls[index - 1]
        guard let native = control.actions[action] else { throw Failure.unsupported_action }
        guard try validate() == lastTitle, let live = inspect(control.element),
              control.matches(live), live.actions[action] == native
        else { throw Failure.stale_snapshot }
        let result: AXError
        if action == "set_value" {
            guard let text = request.text, text.utf16.count <= 512,
                  !text.utf8.contains(0), !protectedText(text) else { throw Failure.invalid_request }
            result = AXUIElementSetAttributeValue(control.element, kAXValueAttribute as CFString, text as CFString)
        } else {
            guard request.text == nil else { throw Failure.invalid_request }
            result = AXUIElementPerformAction(control.element, native as CFString)
        }
        guard result == .success else { throw Failure.action_failed }
        return ["ok": true]
    }
}

private var binding: Binding?

private func reply(_ data: Data) -> Object {
    do {
        guard let request = try? JSONDecoder().decode(Request.self, from: data) else { throw Failure.invalid_request }
        if request.op != "act" { binding?.discard() }
        if request.op == "accessibility" || request.op == "test" {
            // JSONDecoder ignores unknown keys. Neither check takes a target
            // or any other argument, even if a caller tries to supply one.
            guard (try JSONSerialization.jsonObject(with: data) as? Object)?.count == 1
            else { throw Failure.invalid_request }
            let trusted = AXIsProcessTrusted()
            if request.op == "accessibility" { return ["ok": true, "trusted": trusted] }

            // An unbound helper can prove a real AX read against its own
            // Electron parent. Do not enumerate apps, windows or controls.
            guard binding == nil else { throw Failure.test_failed }
            guard trusted else { throw Failure.accessibility_required }
            let parent = getppid()
            guard parent > 1,
                  attribute(AXUIElementCreateApplication(parent), kAXRoleAttribute) as? String == kAXApplicationRole
            else { throw Failure.test_failed }
            return ["ok": true]
        }
        if request.op == "list", binding == nil {
            let apps = NSWorkspace.shared.runningApplications.compactMap { app -> Object? in
                guard let name = eligibleName(app) else { return nil }
                return ["pid": app.processIdentifier, "name": name]
            }
            return ["ok": true, "apps": Array(apps.prefix(64))]
        }
        guard AXIsProcessTrusted() else { throw Failure.accessibility_required }
        if request.op == "bind" {
            guard binding == nil else { throw Failure.already_bound }
            guard let pid = request.pid, pid > 1 else { throw Failure.invalid_request }
            let target = try Binding(pid: pid)
            let title = try target.validate()
            binding = target
            return ["ok": true, "app": target.name, "window": title]
        }
        guard let binding else { throw Failure.not_bound }
        switch request.op {
        case "snapshot": return try binding.snapshot()
        case "act": return try binding.act(request)
        default: throw Failure.invalid_request
        }
    } catch {
        binding?.discard()
        return ["ok": false, "code": (error as? Failure ?? .invalid_request).rawValue]
    }
}

// This only sets our process-wide AX message timeout. Never buffer an
// unbounded line from stdin.
AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 0.25)
private let maximumLine = 32768
private var line = Data()
while true {
    let chunk = FileHandle.standardInput.availableData
    if chunk.isEmpty { break }
    for byte in chunk {
        if byte == 10 {
            autoreleasepool {
                let result = reply(line.count > maximumLine ? Data() : line)
                guard var output = try? JSONSerialization.data(withJSONObject: result) else { exit(1) }
                output.append(10)
                FileHandle.standardOutput.write(output)
            }
            line.removeAll(keepingCapacity: true)
        } else if line.count <= maximumLine {
            line.append(byte)
        }
    }
}
