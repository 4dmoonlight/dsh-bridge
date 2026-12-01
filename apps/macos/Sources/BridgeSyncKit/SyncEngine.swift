import Foundation

public struct SyncReport: Sendable {
    public var pushed: Int
    public var skipped: Int
    public var removed: Int
    public var scanned: Int
}

/// Drives the two halves of the hub protocol from the Mac:
/// host mode pushes local DSH sessions and answers live hub commands;
/// client mode reads sessions other devices pushed.
public final class SyncEngine: @unchecked Sendable {
    public let reader: DSHReader
    public let client: HubClient

    public init(reader: DSHReader, client: HubClient) {
        self.reader = reader
        self.client = client
    }

    /// Incremental pushes default to the 50 most recent sessions. A full push
    /// must read the entire inventory before it can authorize deletions on the Hub.
    public func push(limit: Int? = nil, full: Bool = false, maxMessages: Int = 200) async throws -> SyncReport {
        let inventory = try full ? reader.readAll(limit: limit) : reader.readRecent(limit: limit ?? 50)
        let sessions = inventory.map { $0.trimmed(maxMessages: maxMessages) }
        guard !sessions.isEmpty else {
            return SyncReport(pushed: 0, skipped: 0, removed: 0, scanned: 0)
        }
        let response = try await client.sync(sessions: sessions, full: full)
        return SyncReport(
            pushed: response.accepted.count,
            skipped: response.skipped.count,
            removed: response.removed.count,
            scanned: sessions.count
        )
    }

    /// Host loop: keep a command poll parked and re-push periodically until cancelled.
    public func serveHost(
        pushEverySeconds: Double = 30,
        pollWaitSeconds: Int = 20,
        onLog: @escaping @Sendable (String) -> Void = { _ in }
    ) async {
        var lastPush = Date.distantPast
        while !Task.isCancelled {
            do {
                if Date().timeIntervalSince(lastPush) > pushEverySeconds {
                    let report = try await push()
                    lastPush = Date()
                    onLog("pushed \(report.pushed) session(s), skipped \(report.skipped), scanned \(report.scanned)")
                }
                let command = try await client.pollHostCommand(waitSeconds: pollWaitSeconds)
                guard let command else { continue }
                onLog("hub command " + command.method + " (" + command.id + ")")
                if command.method == "session.fetch", let sessionId = command.params?.sessionId {
                    let session = try? reader.readSession(id: sessionId)
                    try await client.reportHostResult(commandId: command.id, session: session?.trimmed())
                } else {
                    try await client.reportHostResult(commandId: command.id, session: nil)
                }
            } catch {
                onLog("host loop error: " + String(describing: error))
                try? await Task.sleep(nanoseconds: 3_000_000_000)
            }
        }
    }
}
