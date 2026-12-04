/// LocalAgentsCheck — runs `kraki agents --json` from the built-in tentacle to
/// show which coding agents on this Mac can run a session: installed, signed
/// in, and able to list models. Read-only: Kraki reports problems with a hint,
/// it never changes an agent's own setup.

#if os(macOS)
import AppKit
import Foundation
import Observation

@MainActor
@Observable
final class LocalAgentsCheck {
    enum Status: String, Equatable {
        case checking
        case ready
        case needsLogin = "needs_login"
        case notInstalled = "not_installed"
        case error
    }

    struct Agent: Identifiable, Equatable {
        let id: String
        var name: String
        var status: Status
        var version: String?
        var models = 0
        var sampleModels: [String] = []
        var hint: String?
        var installURL: URL?
        /// Set when the installed version is older than Kraki has been tested with.
        var minVersion: String?
        /// Not installed, but the agent's desktop app is ("Claude": Claude.app
        /// without Claude Code set up in it yet).
        var desktopApp: String?

        /// What to do next when only the desktop app is there.
        var desktopAppHint: String? {
            guard status == .notInstalled, desktopApp == "Claude" else { return nil }
            return String(localized: "The Claude app is on this Mac, but Claude Code isn’t set up in it yet. Open Claude, sign in, and open Claude Code (the Code tab) once, or install Claude Code for Terminal, then click Check Again.")
        }
    }

    /// The four agents Kraki supports, in display order, before any result.
    static let placeholders: [Agent] = [
        Agent(id: "claude", name: "Claude Code", status: .checking),
        Agent(id: "codex", name: "Codex", status: .checking),
        Agent(id: "copilot", name: "GitHub Copilot CLI", status: .checking),
        Agent(id: "pi", name: "Pi", status: .checking),
    ]

    /// What every supported agent is, how Kraki finds it, and where to get it.
    /// Shown in the "Supported agents" sheet; the main list only shows what
    /// is installed. Add new agents here (and in the CLI's SETUP_AGENTS).
    struct CatalogEntry: Identifiable {
        let id: String
        let name: String
        let maker: String
        let blurb: String
        let detect: String
        let installURL: URL
    }

    static let catalog: [CatalogEntry] = [
        CatalogEntry(id: "claude", name: "Claude Code", maker: "Anthropic",
                     blurb: String(localized: "Anthropic's coding agent. Needs a Claude plan (Pro, Max, Team…) or an Anthropic API key."),
                     detect: String(localized: "Found as `claude` in Terminal, or inside the Claude desktop app."),
                     installURL: URL(string: "https://code.claude.com/docs/en/quickstart")!),
        CatalogEntry(id: "codex", name: "Codex", maker: "OpenAI",
                     blurb: String(localized: "OpenAI's coding agent. Needs a ChatGPT plan or an OpenAI API key."),
                     detect: String(localized: "Found as `codex` in Terminal, or inside the ChatGPT desktop app."),
                     installURL: URL(string: "https://github.com/openai/codex#readme")!),
        CatalogEntry(id: "copilot", name: "GitHub Copilot CLI", maker: "GitHub",
                     blurb: String(localized: "GitHub Copilot in the terminal. Needs a Copilot plan; Copilot Free works, with limits."),
                     detect: String(localized: "Found as `copilot` in Terminal."),
                     installURL: URL(string: "https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli")!),
        CatalogEntry(id: "pi", name: "Pi", maker: "Earendil",
                     blurb: String(localized: "A free, open coding agent. Connect it to a model provider with an API key or a plan you already have."),
                     detect: String(localized: "Found as `pi` in Terminal."),
                     installURL: URL(string: "https://github.com/earendil-works/pi#readme")!),
    ]

    /// Installed agents (ready, not signed in, or failing to start) — the
    /// only ones the main list shows. Not-installed agents live in the
    /// "Supported agents" sheet.
    var installedAgents: [Agent] {
        Self.installed(displayedAgents, resultOrder: resultOrder)
    }

    /// Installed agents in the order their results arrived, so a slow agent
    /// is added below the rows already shown instead of pushing them down.
    static func installed(_ agents: [Agent], resultOrder: [String]) -> [Agent] {
        let rank = Dictionary(resultOrder.enumerated().map { ($1, $0) }, uniquingKeysWith: { first, _ in first })
        return agents
            .filter { $0.status != .notInstalled && $0.status != .checking }
            .enumerated()
            .sorted { (rank[$0.element.id] ?? Int.max, $0.offset) < (rank[$1.element.id] ?? Int.max, $1.offset) }
            .map(\.element)
    }

    /// Agent ids in the order their first result arrived.
    private(set) var resultOrder: [String] = []

    /// True once every agent has a result.
    var hasResults: Bool { !displayedAgents.contains { $0.status == .checking } }

    private(set) var agents: [Agent] = LocalAgentsCheck.placeholders
    private(set) var isRunning = false
    private(set) var failure: String?

    var readyCount: Int { displayedAgents.filter { $0.status == .ready }.count }

    /// Agents this Mac's running Kraki already serves, with their model count.
    /// The daemon is the ground truth: a one-off check can miss an agent that
    /// is working (e.g. its sign-in lives in a Keychain item that a second,
    /// short-lived process could not read right after login).
    var running: [String: Int] = [:]

    /// `agents` with anything the running daemon serves shown as ready.
    var displayedAgents: [Agent] { Self.merging(agents, running: running) }

    static func merging(_ agents: [Agent], running: [String: Int]) -> [Agent] {
        agents.map { agent in
            guard let models = running[agent.id], models > 0,
                  agent.status == .needsLogin || agent.status == .error else { return agent }
            var a = agent
            a.status = .ready
            a.models = models
            a.hint = nil
            return a
        }
    }

    @ObservationIgnored private var process: Process?
    @ObservationIgnored private var buffer = Data()

    /// Apply one NDJSON line. Pure for testing.
    static func apply(line: String, to agents: [Agent]) -> [Agent] {
        guard let data = line.data(using: .utf8),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              json["event"] as? String == "agent",
              let id = json["id"] as? String else { return agents }
        var result = Agent(
            id: id,
            name: json["name"] as? String ?? id,
            status: Status(rawValue: json["status"] as? String ?? "") ?? .error,
            version: json["version"] as? String,
            models: json["models"] as? Int ?? 0,
            sampleModels: json["sampleModels"] as? [String] ?? [],
            hint: json["hint"] as? String,
            installURL: (json["installUrl"] as? String).flatMap(URL.init(string:)),
            minVersion: json["minVersion"] as? String,
            desktopApp: json["desktopApp"] as? String
        )
        var next = agents
        if let i = next.firstIndex(where: { $0.id == id }) {
            if result.name.isEmpty { result.name = next[i].name }
            next[i] = result
        } else {
            next.append(result)
        }
        return next
    }

    static func agentId(line: String) -> String? {
        guard let data = line.data(using: .utf8),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              json["event"] as? String == "agent" else { return nil }
        return json["id"] as? String
    }

    #if DEBUG
    /// Fixed results for previews and snapshot tests.
    static func preview(_ agents: [Agent]) -> LocalAgentsCheck {
        let check = LocalAgentsCheck()
        check.agents = agents
        check.previewOnly = true
        return check
    }
    #endif
    @ObservationIgnored private(set) var previewOnly = false

    func run(binaryPath: String) {
        guard !previewOnly else { return }
        cancel()
        // Check Again keeps the rows on screen and updates them in place as
        // results arrive; only the first check starts from placeholders.
        if !agents.contains(where: { $0.status != .checking }) {
            agents = Self.placeholders
            resultOrder = []
        }
        failure = nil
        isRunning = true
        buffer = Data()

        let process = Process()
        process.executableURL = URL(fileURLWithPath: binaryPath)
        process.arguments = ["agents", "--json"]
        let out = Pipe()
        process.standardOutput = out
        process.standardError = FileHandle.nullDevice
        out.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let chunk = handle.availableData
            Task { @MainActor [weak self] in self?.consume(chunk) }
        }
        process.terminationHandler = { [weak self] proc in
            Task { @MainActor [weak self] in self?.finished(proc) }
        }
        do {
            try process.run()
            self.process = process
        } catch {
            out.fileHandleForReading.readabilityHandler = nil
            isRunning = false
            failure = String(localized: "Couldn't check the agents on this Mac: \(error.localizedDescription)")
        }
    }

    func cancel() {
        if let process, process.isRunning { process.terminate() }
        process = nil
        isRunning = false
    }

    private func consume(_ chunk: Data) {
        guard !chunk.isEmpty else { return }
        buffer.append(chunk)
        while let newline = buffer.firstIndex(of: 0x0A) {
            let lineData = buffer[buffer.startIndex..<newline]
            buffer.removeSubrange(buffer.startIndex...newline)
            if let line = String(data: lineData, encoding: .utf8) {
                agents = Self.apply(line: line, to: agents)
                if let id = Self.agentId(line: line), !resultOrder.contains(id) { resultOrder.append(id) }
            }
        }
    }

    private func finished(_ finished: Process) {
        guard finished === process else { return }
        if let pipe = finished.standardOutput as? Pipe {
            pipe.fileHandleForReading.readabilityHandler = nil
            consume(pipe.fileHandleForReading.readDataToEndOfFile())
        }
        process = nil
        isRunning = false
        // Anything still "checking" never reported back.
        agents = agents.map { agent in
            guard agent.status == .checking else { return agent }
            var a = agent
            a.status = .error
            a.hint = String(localized: "Couldn't check \(agent.name).")
            return a
        }
    }
}

#endif
