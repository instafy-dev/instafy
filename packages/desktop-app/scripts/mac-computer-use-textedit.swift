import AppKit

// Smoke test only. Keep the Launch Services instance itself until the test
// closes stdin, including when a failed bind or Electron exit ends the test.
guard CommandLine.arguments.count == 2 else { exit(1) }
let file = URL(fileURLWithPath: CommandLine.arguments[1])
let textEdit = URL(fileURLWithPath: "/System/Applications/TextEdit.app")
let existing = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.TextEdit")
let configuration = NSWorkspace.OpenConfiguration()
configuration.createsNewApplicationInstance = true
configuration.addsToRecentItems = false
configuration.promptsUserIfNeeded = false
configuration.arguments = ["-ApplePersistenceIgnoreState", "YES"]
signal(SIGPIPE, SIG_IGN)
NSWorkspace.shared.open([file], withApplicationAt: textEdit, configuration: configuration) { app, error in
    guard let app, app.bundleURL?.path == textEdit.path, app.processIdentifier > 1,
          !existing.contains(where: { $0.isEqual(app) }) else { exit(1) }
    if error == nil {
        try? FileHandle.standardOutput.write(contentsOf: Data("\(app.processIdentifier)\n".utf8))
        _ = FileHandle.standardInput.readDataToEndOfFile()
    }
    let stopped = app.isTerminated || app.forceTerminate()
    exit(stopped && error == nil ? 0 : 1)
}
RunLoop.main.run()
