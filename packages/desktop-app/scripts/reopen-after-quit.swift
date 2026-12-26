import AppKit

// Launch Services can still activate the old process while Chromium finishes
// writing the profile. Electron no longer runs its event loop at that point.
let pid = getppid()
guard pid > 1, let parent = NSRunningApplication(processIdentifier: pid),
      let bundle = parent.bundleURL,
      bundle.appendingPathComponent("Contents/Helpers/instafy-reopen").path == Bundle.main.executableURL?.path
else { exit(0) }

let workspace = NSWorkspace.shared
let center = workspace.notificationCenter
// A normal quit hides and deactivates the app. A reopen can reactivate it
// before this helper starts, but the stopped app cannot unhide itself.
var reopen = parent.isHidden && parent.isActive
center.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { note in
    if parent.isEqual(note.userInfo?[NSWorkspace.applicationUserInfoKey]) && parent.isHidden {
        reopen = true
    }
}
center.addObserver(forName: NSWorkspace.didTerminateApplicationNotification, object: nil, queue: .main) { note in
    guard parent.isEqual(note.userInfo?[NSWorkspace.applicationUserInfoKey]) else { return }
    guard reopen else { exit(0) }
    let config = NSWorkspace.OpenConfiguration()
    config.allowsRunningApplicationSubstitution = false
    config.promptsUserIfNeeded = false
    workspace.openApplication(at: bundle, configuration: config) { _, _ in exit(0) }
}
center.addObserver(forName: NSWorkspace.willPowerOffNotification, object: nil, queue: .main) { _ in exit(0) }
if !parent.isTerminated {
    RunLoop.main.run(until: Date(timeIntervalSinceNow: 20))
}
