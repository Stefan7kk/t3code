// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ServerClaudeSetupResult, ServerClaudeTool } from "@t3tools/contracts";

/**
 * Lists and toggles Claude Code extras from `~/.claude`. Disabling moves an entry to our own stash, never deletes it.
 * shortcut: Claude Code rewrites `~/.claude.json` too, so a racing toggle can lose a write; add a lock if seen.
 */

type Json = Record<string, unknown>;

/** What "Apply our setup" changed, so "Restore my setup" can put exactly that back. */
interface SetupRecord {
  disabledPlugins: string[];
  stashedMcp: string[];
}

interface Stash {
  setup?: SetupRecord | undefined;
  mcp: Record<string, unknown>;
  hooks: Partial<Record<string, Array<{ event: string; group: unknown }>>>;
}

const RTK_ID = "hook:rtk";

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function paths(home: string) {
  const claudeDir = NodePath.join(home, ".claude");
  return {
    claudeDir,
    settings: NodePath.join(claudeDir, "settings.json"),
    claudeJson: NodePath.join(home, ".claude.json"),
    stash: NodePath.join(claudeDir, "t3-disabled-tools.json"),
    skills: NodePath.join(claudeDir, "skills"),
    skillsDisabled: NodePath.join(claudeDir, "skills-disabled"),
  };
}

function readJson(file: string): Json {
  let text: string;
  try {
    text = NodeFS.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  if (text.trim() === "") return {};
  // A parse error must stop the toggle: never overwrite a file we could not read.
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) throw new Error(`${file} is not a JSON object`);
  return parsed;
}

const hasOwn = (object: object, key: string): boolean => Object.hasOwn(object, key);

function writeJson(file: string, value: Json): void {
  // Keep the first backup only: a rolling copy would soon hold our own earlier edit.
  const backup = `${file}.t3-backup`;
  let mode = 0o600;
  if (NodeFS.existsSync(file)) {
    if (!NodeFS.existsSync(backup)) NodeFS.copyFileSync(file, backup);
    mode = NodeFS.statSync(file).mode & 0o777;
  }
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  const tmp = `${file}.t3-tmp`;
  NodeFS.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode });
  NodeFS.renameSync(tmp, file);
}

function readStash(file: string, read: (file: string) => Json = readJson): Stash {
  const raw = read(file);
  return {
    setup: isRecord(raw.setup) ? (raw.setup as unknown as SetupRecord) : undefined,
    mcp: isRecord(raw.mcp) ? raw.mcp : {},
    hooks: isRecord(raw.hooks) ? (raw.hooks as Stash["hooks"]) : {},
  };
}

const isRtkCommand = (command: unknown): boolean =>
  typeof command === "string" &&
  /^"?(?:[^"\s]*[\\/])?rtk(?:\.exe)?"?\s+hook\b/i.test(command.trim());

const isRtkHook = (hook: unknown): boolean => isRecord(hook) && isRtkCommand(hook.command);

const groupHasRtk = (group: unknown): group is Json & { hooks: unknown[] } =>
  isRecord(group) && Array.isArray(group.hooks) && group.hooks.some(isRtkHook);

function activeRtkHookCount(settings: Json): number {
  const hooks = isRecord(settings.hooks) ? settings.hooks : {};
  return Object.values(hooks).reduce<number>(
    (count, groups) => count + (Array.isArray(groups) ? groups.filter(groupHasRtk).length : 0),
    0,
  );
}

function listDirectories(dir: string): string[] {
  try {
    return NodeFS.readdirSync(dir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() && NodeFS.existsSync(NodePath.join(dir, entry.name, "SKILL.md")),
      )
      .map((entry) => entry.name)
      .toSorted();
  } catch {
    return [];
  }
}

export function listClaudeTools(home: string = NodeOS.homedir()): ServerClaudeTool[] {
  const p = paths(home);
  // One unreadable file must not blank the whole list.
  const safeRead = (file: string): Json => {
    try {
      return readJson(file);
    } catch {
      return {};
    }
  };
  const settings = safeRead(p.settings);
  const stash = readStash(p.stash, safeRead);
  const tools: ServerClaudeTool[] = [];

  const plugins = isRecord(settings.enabledPlugins) ? settings.enabledPlugins : {};
  for (const [key, value] of Object.entries(plugins)) {
    tools.push({
      id: `plugin:${key}`,
      name: key.split("@")[0] ?? key,
      kind: "plugin",
      enabled: value === true,
      detail: key,
    });
  }

  const claudeJson = safeRead(p.claudeJson);
  const liveMcp = isRecord(claudeJson.mcpServers) ? claudeJson.mcpServers : {};
  for (const name of Object.keys(liveMcp)) {
    tools.push({ id: `mcp:${name}`, name, kind: "mcp", enabled: true, detail: "MCP server" });
  }
  for (const name of Object.keys(stash.mcp)) {
    if (!hasOwn(liveMcp, name))
      tools.push({ id: `mcp:${name}`, name, kind: "mcp", enabled: false, detail: "MCP server" });
  }

  if (activeRtkHookCount(settings) > 0) {
    tools.push({
      id: RTK_ID,
      name: "RTK",
      kind: "hook",
      enabled: true,
      detail: "Shortens shell command output",
    });
  } else if ((stash.hooks[RTK_ID] ?? []).length > 0) {
    tools.push({
      id: RTK_ID,
      name: "RTK",
      kind: "hook",
      enabled: false,
      detail: "Shortens shell command output",
    });
  }

  for (const name of listDirectories(p.skills)) {
    tools.push({ id: `skill:${name}`, name, kind: "skill", enabled: true, detail: "Skill" });
  }
  for (const name of listDirectories(p.skillsDisabled)) {
    tools.push({ id: `skill:${name}`, name, kind: "skill", enabled: false, detail: "Skill" });
  }

  return tools;
}

export function setClaudeToolEnabled(
  id: string,
  enabled: boolean,
  home: string = NodeOS.homedir(),
): ServerClaudeTool[] {
  const p = paths(home);
  const separator = id.indexOf(":");
  const kind = id.slice(0, separator);
  const key = id.slice(separator + 1);
  if (separator < 1 || key === "") throw new Error(`Unknown tool id: ${id}`);

  if (kind === "plugin") {
    const settings = readJson(p.settings);
    const plugins = isRecord(settings.enabledPlugins) ? settings.enabledPlugins : {};
    if (!hasOwn(plugins, key)) throw new Error(`Plugin not found: ${key}`);
    writeJson(p.settings, { ...settings, enabledPlugins: { ...plugins, [key]: enabled } });
  } else if (kind === "mcp") {
    const config = readJson(p.claudeJson);
    const live = isRecord(config.mcpServers) ? { ...config.mcpServers } : {};
    const stash = readStash(p.stash);
    if (enabled) {
      if (hasOwn(live, key)) return listClaudeTools(home);
      if (!hasOwn(stash.mcp, key)) throw new Error(`MCP server not found: ${key}`);
      live[key] = stash.mcp[key];
      delete stash.mcp[key];
      // Write the stash last-but-one: a crash between the two files leaves the server enabled, never lost.
      writeJson(p.claudeJson, { ...config, mcpServers: live });
      writeJson(p.stash, stash as unknown as Json);
    } else {
      if (!hasOwn(live, key)) return listClaudeTools(home);
      // Stash first so the config is never removed before a copy exists.
      stash.mcp[key] = live[key];
      writeJson(p.stash, stash as unknown as Json);
      delete live[key];
      writeJson(p.claudeJson, { ...config, mcpServers: live });
    }
  } else if (kind === "hook" && id === RTK_ID) {
    setRtkHookEnabled(p, enabled);
  } else if (kind === "skill") {
    if (/[\\/]|^\.\.?$/.test(key)) throw new Error(`Invalid skill name: ${key}`);
    const from = NodePath.join(enabled ? p.skillsDisabled : p.skills, key);
    const to = NodePath.join(enabled ? p.skills : p.skillsDisabled, key);
    if (NodeFS.existsSync(from) && !NodeFS.existsSync(NodePath.join(from, "SKILL.md"))) {
      throw new Error(`Not a skill: ${key}`);
    }
    if (!NodeFS.existsSync(from)) {
      if (NodeFS.existsSync(to)) return listClaudeTools(home);
      throw new Error(`Skill not found: ${key}`);
    }
    if (NodeFS.existsSync(to)) throw new Error(`Skill already exists at ${to}`);
    NodeFS.mkdirSync(NodePath.dirname(to), { recursive: true });
    NodeFS.renameSync(from, to);
  } else {
    throw new Error(`Unknown tool id: ${id}`);
  }
  return listClaudeTools(home);
}

function setRtkHookEnabled(p: ReturnType<typeof paths>, enabled: boolean): void {
  const settings = readJson(p.settings);
  const stash = readStash(p.stash);
  const hooks: Json = isRecord(settings.hooks) ? { ...settings.hooks } : {};

  if (!enabled) {
    const removed: Array<{ event: string; group: unknown }> = [];
    for (const [event, groups] of Object.entries(hooks)) {
      if (!Array.isArray(groups)) continue;
      const kept: unknown[] = [];
      for (const group of groups) {
        if (!groupHasRtk(group)) {
          kept.push(group);
          continue;
        }
        // Only RTK's own entries leave; the user's other hooks in the same group stay put.
        removed.push({ event, group: { ...group, hooks: group.hooks.filter(isRtkHook) } });
        const rest = group.hooks.filter((hook) => !isRtkHook(hook));
        if (rest.length > 0) kept.push({ ...group, hooks: rest });
      }
      if (kept.length > 0) hooks[event] = kept;
      else delete hooks[event];
    }
    if (removed.length === 0) return;
    // Replace, never append: a retry after a failed settings write must not stash twice.
    stash.hooks[RTK_ID] = removed;
    writeJson(p.stash, stash as unknown as Json);
    const { hooks: _removed, ...rest } = settings;
    writeJson(p.settings, Object.keys(hooks).length === 0 ? rest : { ...rest, hooks });
    return;
  }

  const saved = stash.hooks[RTK_ID] ?? [];
  if (saved.length === 0) return;
  for (const { event, group } of saved) {
    if (!isRecord(group) || !Array.isArray(group.hooks)) continue;
    const current: unknown[] = Array.isArray(hooks[event]) ? [...(hooks[event] as unknown[])] : [];
    const present = new Set(
      current.flatMap((entry) =>
        isRecord(entry) && Array.isArray(entry.hooks)
          ? entry.hooks.map((hook) => (isRecord(hook) ? hook.command : undefined))
          : [],
      ),
    );
    const toAdd = group.hooks.filter((hook) => !(isRecord(hook) && present.has(hook.command)));
    if (toAdd.length === 0) continue;
    const index = current.findIndex((entry) => isRecord(entry) && entry.matcher === group.matcher);
    const target = current[index];
    if (index >= 0 && isRecord(target) && Array.isArray(target.hooks)) {
      current[index] = { ...target, hooks: [...target.hooks, ...toAdd] };
    } else {
      current.push({ ...group, hooks: toAdd });
    }
    hooks[event] = current;
  }
  writeJson(p.settings, { ...settings, hooks });
  delete stash.hooks[RTK_ID];
  writeJson(p.stash, stash as unknown as Json);
}

// Fork policy: new installs can switch to our tool set in one click. Nothing is deleted: other
// plugins are switched off and other MCP servers are stashed, both reversible with restoreClaudeSetup.

const VETTED = { name: "t3code-vetted", repo: "Stefan7kk/t3code-vetted-plugins" } as const;
const RECOMMENDED_PLUGINS = [
  {
    id: "ponytail@ponytail",
    on: true,
    marketplace: { name: "ponytail", repo: "DietrichGebert/ponytail" },
  },
  {
    id: "frontend-design@claude-plugins-official",
    on: true,
    marketplace: { name: "claude-plugins-official", repo: "anthropics/claude-plugins-official" },
  },
  { id: "ffmpeg-skill@t3code-vetted", on: true, marketplace: VETTED },
  { id: "context-engineering@t3code-vetted", on: true, marketplace: VETTED },
  { id: "caveman@t3code-vetted", on: true, marketplace: VETTED },
  // Installed but off: heavy or niche, switch on from Settings, Plugins when needed.
  { id: "craft-anything@t3code-vetted", on: false, marketplace: VETTED },
  {
    id: "ui-ux-pro-max@ui-ux-pro-max-skill",
    on: false,
    marketplace: { name: "ui-ux-pro-max-skill", repo: "nextlevelbuilder/ui-ux-pro-max-skill" },
  },
] as const;

const npx = (...args: string[]) =>
  NodePath.sep === "\\"
    ? { type: "stdio", command: "cmd", args: ["/c", "npx", "-y", ...args], env: {} }
    : { type: "stdio", command: "npx", args: ["-y", ...args], env: {} };

// Pinned versions: a later upstream release must not reach every machine unreviewed.
const RECOMMENDED_MCP: Record<string, { on: boolean; config: unknown }> = {
  context7: { on: true, config: npx("@upstash/context7-mcp@4.9.0") },
  playwright: {
    on: true,
    config: npx("@playwright/mcp@0.0.86", "--isolated", "--browser", "chromium", "--headless"),
  },
  // Installed but off: it is a 180 MB reverse-engineering toolkit most people never need.
  rea: { on: false, config: npx("rea-agents@6.10.1", "mcp") },
};

function runClaude(args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile("claude", args, { windowsHide: true, timeout: 180_000 }, (error) =>
      resolve(error ? error.message.split("\n")[0] : undefined),
    );
  });
}

export async function applyClaudeSetup(
  home: string = NodeOS.homedir(),
  installPlugins = true,
): Promise<ServerClaudeSetupResult> {
  const p = paths(home);
  const notes: string[] = [];
  const wanted = new Set<string>(RECOMMENDED_PLUGINS.map((plugin) => plugin.id));

  // The CLI installs the plugin files; if it is missing we still record the intent below.
  const addedMarketplaces = new Set<string>();
  for (const plugin of installPlugins ? RECOMMENDED_PLUGINS : []) {
    let added: string | undefined;
    if (!addedMarketplaces.has(plugin.marketplace.repo)) {
      added = await runClaude(["plugin", "marketplace", "add", plugin.marketplace.repo]);
      if (added === undefined) addedMarketplaces.add(plugin.marketplace.repo);
    }
    const failed = added ?? (await runClaude(["plugin", "install", plugin.id]));
    notes.push(
      failed === undefined
        ? `Installed ${plugin.id}.`
        : `Could not install ${plugin.id} now (${failed}). It is enabled and Claude Code will fetch it on next start.`,
    );
  }

  const stash = readStash(p.stash);
  const record: SetupRecord = stash.setup ?? { disabledPlugins: [], stashedMcp: [] };

  const settings = readJson(p.settings);
  const plugins: Record<string, unknown> = isRecord(settings.enabledPlugins)
    ? { ...settings.enabledPlugins }
    : {};
  const marketplaces: Record<string, unknown> = isRecord(settings.extraKnownMarketplaces)
    ? { ...settings.extraKnownMarketplaces }
    : {};
  for (const [id, value] of Object.entries(plugins)) {
    if (!wanted.has(id) && value === true) {
      plugins[id] = false;
      if (!record.disabledPlugins.includes(id)) record.disabledPlugins.push(id);
    }
  }
  for (const plugin of RECOMMENDED_PLUGINS) {
    plugins[plugin.id] = plugin.on;
    if (!hasOwn(marketplaces, plugin.marketplace.name)) {
      marketplaces[plugin.marketplace.name] = {
        source: { source: "github", repo: plugin.marketplace.repo },
      };
    }
  }

  const config = readJson(p.claudeJson);
  const live: Record<string, unknown> = isRecord(config.mcpServers) ? { ...config.mcpServers } : {};
  for (const [name, value] of Object.entries(live)) {
    if (name in RECOMMENDED_MCP) continue;
    stash.mcp[name] = value;
    delete live[name];
    if (!record.stashedMcp.includes(name)) record.stashedMcp.push(name);
  }
  for (const [name, { on, config: serverConfig }] of Object.entries(RECOMMENDED_MCP)) {
    if (hasOwn(live, name) || hasOwn(stash.mcp, name)) continue;
    if (on) live[name] = serverConfig;
    else stash.mcp[name] = serverConfig;
  }

  // Stash and record first, so nothing is ever removed before a copy exists.
  stash.setup = record;
  writeJson(p.stash, stash as unknown as Json);
  writeJson(p.claudeJson, { ...config, mcpServers: live });
  writeJson(p.settings, {
    ...settings,
    enabledPlugins: plugins,
    extraKnownMarketplaces: marketplaces,
  });

  notes.push(
    `Switched off ${record.disabledPlugins.length} other plugin(s) and ${record.stashedMcp.length} other MCP server(s). "Restore my setup" turns them back on.`,
    "Applies to new Claude Code sessions.",
  );
  return { tools: listClaudeTools(home), notes };
}

export function restoreClaudeSetup(home: string = NodeOS.homedir()): ServerClaudeSetupResult {
  const p = paths(home);
  const stash = readStash(p.stash);
  const record = stash.setup;
  if (record === undefined) {
    return { tools: listClaudeTools(home), notes: ["Nothing to restore."] };
  }

  const settings = readJson(p.settings);
  const plugins: Record<string, unknown> = isRecord(settings.enabledPlugins)
    ? { ...settings.enabledPlugins }
    : {};
  for (const id of record.disabledPlugins) if (hasOwn(plugins, id)) plugins[id] = true;

  const config = readJson(p.claudeJson);
  const live: Record<string, unknown> = isRecord(config.mcpServers) ? { ...config.mcpServers } : {};
  for (const name of record.stashedMcp) {
    if (hasOwn(stash.mcp, name) && !hasOwn(live, name)) live[name] = stash.mcp[name];
    delete stash.mcp[name];
  }

  // Live files first, record last: a crash in between leaves the setup restorable, never half-lost.
  writeJson(p.claudeJson, { ...config, mcpServers: live });
  writeJson(p.settings, { ...settings, enabledPlugins: plugins });
  delete stash.setup;
  writeJson(p.stash, stash as unknown as Json);
  return {
    tools: listClaudeTools(home),
    notes: [
      "Your earlier plugins and MCP servers are back on. Applies to new Claude Code sessions.",
    ],
  };
}
