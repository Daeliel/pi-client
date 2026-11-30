import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CONFIG_DIR_NAME, foundationConfigPaths } from "../shared/config-paths";
import { readJsonConfig, writeFileAtomic } from "../shared/json-config";

export interface ResearchConfig {
  enabled: boolean;
  /** Stored in ~/.pi/research.config.json via /research key — env BRAVE_API_KEY wins if set. */
  apiKey?: string;
  maxResults: number;
  /** Page text per search result (only the top `contentResults` get any). */
  maxContentChars: number;
  /** How many of the top search results get their page text fetched. The rest are title + snippet. */
  contentResults: number;
  /** Page text limit for fetch_web_page — one page the model chose, so it may be longer. */
  maxPageChars: number;
  includeContentDefault: boolean;
  fetchTimeoutMs: number;
  defaultCountry: string;
  /** browse_page / browse_follow: read pages in a real (headless, signed-out) browser. */
  browse: boolean;
  /** Page text limit per browser view. */
  browseMaxChars: number;
  /** Longest wait for a page to finish loading. */
  browseTimeoutMs: number;
  /** Browser steps (opens, clicks, scrolls) per message from the user. */
  browseStepsPerPrompt: number;
  /** Browser steps for one /research deep run. */
  browseDeepSteps: number;
  /** Chrome or Edge to use; found automatically when empty. */
  browserExecutable?: string;
  /** Let the browser open localhost and private network addresses (tests only). */
  browseAllowPrivateHosts: boolean;
  /** Close the browser after this long without a browse step. */
  browseIdleCloseMs: number;
  /** A human check (CAPTCHA) on a page: "ask" offers you a window to solve it, "skip" moves on. */
  checks: "ask" | "skip";
  /** Use the research browser profile you signed in to (/research login <site>); off = always signed out. */
  logins: boolean;
}

export const DEFAULT_CONFIG: ResearchConfig = {
  enabled: true,
  maxResults: 5,
  maxContentChars: 2500,
  contentResults: 2,
  maxPageChars: 8000,
  includeContentDefault: true,
  fetchTimeoutMs: 15000,
  defaultCountry: "US",
  browse: true,
  browseMaxChars: 8000,
  browseTimeoutMs: 20000,
  browseStepsPerPrompt: 12,
  browseDeepSteps: 60,
  browseAllowPrivateHosts: false,
  browseIdleCloseMs: 300000,
  checks: "ask",
  logins: false,
};

function readJson(file: string): Partial<ResearchConfig> | null {
  return readJsonConfig<ResearchConfig>(file);
}

export function userResearchConfigPath(): string {
  return path.join(os.homedir(), CONFIG_DIR_NAME, "research.config.json");
}

/** Layer defaults < user ~/.pi < project .pi < legacy project root. */
export function loadConfig(cwd: string): ResearchConfig {
  const layers = foundationConfigPaths(cwd, "research.config.json");
  let cfg: ResearchConfig = { ...DEFAULT_CONFIG };
  for (const file of layers) {
    const override = readJson(file);
    if (!override) continue;
    cfg = { ...cfg, ...override };
  }
  // Only you decide these, in ~/.pi: a project (perhaps one you just downloaded) must not
  // sign the agent in to your sites or open your local network to it.
  const user = readJson(userResearchConfigPath()) ?? {};
  cfg.logins = user.logins === true;
  cfg.browseAllowPrivateHosts = user.browseAllowPrivateHosts === true;
  if (cfg.checks !== "skip") cfg.checks = "ask";
  return cfg;
}

export function resolveApiKey(config: ResearchConfig): string | null {
  const fromEnv = process.env.BRAVE_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  const fromFile = config.apiKey?.trim();
  return fromFile || null;
}

export function maskApiKey(key: string): string {
  if (key.length <= 8) return "****";
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

export function apiKeySource(config: ResearchConfig): "env" | "file" | "none" {
  if (process.env.BRAVE_API_KEY?.trim()) return "env";
  if (config.apiKey?.trim()) return "file";
  return "none";
}

/** Save API key to user-global config only (never the project repo). */
export function saveUserApiKey(apiKey: string): string {
  const file = userResearchConfigPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let existing: Partial<ResearchConfig> = {};
  const current = readJson(file);
  if (current) existing = current;
  const next = { ...existing, apiKey: apiKey.trim() };
  // It holds a key: readable by this user only.
  writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`, 0o600);
  return file;
}

/** Save settings to the user config (~/.pi/research.config.json), keeping what is there. */
export function saveUserSettings(settings: Partial<ResearchConfig>): string {
  const file = userResearchConfigPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const next = { ...(readJson(file) ?? {}), ...settings };
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return file;
}

export function clearUserApiKey(): boolean {
  const file = userResearchConfigPath();
  if (!fs.existsSync(file)) return false;
  const current = readJson(file);
  if (!current) return false;
  const { apiKey: _removed, ...rest } = current;
  if (Object.keys(rest).length === 0) {
    fs.unlinkSync(file);
    return true;
  }
  writeFileAtomic(file, `${JSON.stringify(rest, null, 2)}\n`, 0o600);
  return true;
}
