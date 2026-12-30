// Load only the chosen command. Eagerly importing sync/init/backup here made
// every desktop launch load the whole collector before serve could listen.

async function run(argv) {
  const [command, ...rest] = argv;

  // No args → launch dashboard
  if (!command) {
    await require("./commands/serve").cmdServe(argv);
    return;
  }

  if (command === "-h" || command === "--help") {
    printHelp();
    return;
  }

  if (command === "-v" || command === "--version") {
    const pkg = require("../package.json");
    console.log(`v${pkg.version}`);
    return;
  }

  switch (command) {
    case "serve":
      await require("./commands/serve").cmdServe(rest);
      return;
    case "init":
      await require("./commands/init").cmdInit(rest);
      return;
    case "sync":
      await require("./commands/sync").cmdSync(rest);
      return;
    case "status":
      await require("./commands/status").cmdStatus(rest);
      return;
    case "diagnostics":
      await require("./commands/diagnostics").cmdDiagnostics(rest);
      return;
    case "doctor":
      await require("./commands/doctor").cmdDoctor(rest);
      return;
    case "uninstall":
      await require("./commands/uninstall").cmdUninstall(rest);
      return;
    case "device-login":
      await require("./commands/device-login").cmdDeviceLogin(rest);
      return;
    case "wrapped":
      await require("./commands/wrapped").cmdWrapped(rest);
      return;
    case "sessions":
      await require("./commands/sessions").cmdSessions(rest);
      return;
    case "backup":
      await require("./commands/backup").cmdBackup(rest);
      return;
    case "restore":
      await require("./commands/backup").cmdRestore(rest);
      return;
    case "official-account":
      await require("./commands/official-account").cmdOfficialAccount(rest);
      return;
    default:
      throw new Error(`Unknown command: ${command}`);
  }
}

function printHelp() {
  // Keep this short; npx users want quick guidance.
  process.stdout.write(
    [
      "tokentracker",
      "",
      "Usage:",
      "  npx tokentracker                                         Open local dashboard",
      "  npx tokentracker -v, --version                           Show version info",
      "  npx tokentracker [--debug] serve [--port 7680] [--no-open] [--no-sync]",
      "  npx tokentracker [--debug] init [--yes] [--dry-run] [--no-open] [--link-code <code>]",
      "  npx tokentracker [--debug] sync [--auto] [--drain] [--from-openclaw]",
      "  npx tokentracker sync --cursor-csv <file>  Import your personal unified usage export locally",
      "  npx tokentracker sync --backfill-priority-cost  Re-send queue history so the cloud keeps Codex Priority token subsets",
      "  npx tokentracker [--debug] status [--probe-keychain] [--probe-keychain-details]",
      "  npx tokentracker [--debug] diagnostics [--out diagnostics.json]",
      "  npx tokentracker [--debug] doctor [--json] [--out doctor.json] [--base-url <url>]",
      "  npx tokentracker [--debug] uninstall [--purge]",
      "  npx tokentracker [--debug] device-login [--json] [--base-url <url>]",
      "  npx tokentracker [--debug] wrapped [--year 2026] [--json]",
      "  npx tokentracker sessions [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--format json|csv] [--out file] [--refresh] [--no-git] [--include-precision]",
      "  npx tokentracker [--debug] backup [--out <path>]",
      "  npx tokentracker [--debug] restore <backup.ttbackup> [--force]",
      "  npx tokentracker official-account status|workspaces|bind --workspace <key>|unbind|verify [--json]",
      "",
      "Notes:",
      "  - sessions --format csv --include-precision: append usage/coverage columns; the default CSV schema is unchanged.",
      "  - init: consent first, local setup next, browser sign-in last.",
      "  - --yes skips the consent menu (non-interactive safe).",
      "  - --dry-run previews changes without writing files.",
      "  - optional: --link-code <code> skips browser login when provided by Dashboard.",
      "  - Every Code notify installs when ~/.code/config.toml exists.",
      "  - OpenClaw session plugin auto-links when OpenClaw is installed (requires hooks.allowConversationAccess enabled + gateway restart).",
      "  - auto sync waits for a device token.",
      "  - optional: --dashboard-url for hosted landing.",
      "  - sync parses ~/.codex/sessions/**/rollout-*.jsonl and ~/.code/sessions/**/rollout-*.jsonl, then uploads token deltas.",
      "  - --from-openclaw marks sync runs triggered by the OpenClaw session plugin.",
      "  - --backfill-priority-cost runs once after an upgrade: the append-only queue is re-sent so already-uploaded hours gain the Priority (Fast) token columns the cloud bills at 2x. It resumes if interrupted and never repeats once complete.",
      "  - --debug shows original backend errors.",
      "  - device-login pairs a headless CLI / SSH session with a browser sign-in (15-min code).",
      "  - sessions exports metadata-only Claude/Codex/Grok/ZCode efficiency analytics; no prompt or response text is retained.",
      "  - backup/restore 打包并还原 ~/.tokentracker/tracker 的全部本地数据（.ttbackup）；还原会覆盖同名文件，先退出应用再 --force。",
      "",
    ].join("\n"),
  );
}

module.exports = { run };
