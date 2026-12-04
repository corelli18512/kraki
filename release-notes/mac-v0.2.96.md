# Kraki for Mac 0.2.96

- **You see updates**: when Kraki finds a new version, the menu bar menu offers "Update to Kraki …", a notification says so, and the update window comes up in front the next time you open Kraki. Before, it opened behind other windows and nobody saw it. It no longer pops up during first-time setup, and an update that fails to download now says so in front instead of hiding behind.
- **Updates reach Macs in mainland China**: Kraki reads its update list from kraki.chat first and from GitHub only when that doesn't answer.
- **Removing this Mac** in Devices on another device signs it out. Kraki for Mac says "This Mac was removed from your Kraki account" and how to sign in again.
- **Setup**: says that Kraki brings no AI of its own and what each coding agent needs (its own account, usually a paid plan). Install guides lead to each agent's beginner page. With the Claude app installed but Claude Code not set up in it yet, setup tells you what to do next instead of "not installed".
- After signing in from Terminal, this Mac's Kraki starts instead of spinning on "Bringing this Mac online…", and a window signed in with an API key connects. When macOS can't start Kraki's background helper, Kraki says why.
- After signing out, Sign in with GitHub is there again. Macs set to Traditional Chinese show Kraki in Simplified Chinese. Privacy Policy and Terms open in the app's language.
- Signing in with another account, or this Mac being removed, clears the previous account's chats and drafts from this Mac.
- A running tool shows how long it has been running.
- Built-in Kraki is now 0.39.2: GitHub Copilot CLI 1.0.113+ works again, Claude Code through a company endpoint or relay keeps its own model, Codex offers your configured model first.
