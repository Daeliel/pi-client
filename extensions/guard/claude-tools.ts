import { dangerousCommand, editFindings, outwardCommand, secretCommand, secretRead, shellWrites, type Finding } from "./rules";

/**
 * Claude Code's permission questions (its tool name and input, as --permission-prompt-tool
 * gets them) in the guard's terms, so a Claude worker is judged by the same rules as a Pi
 * worker. Tools not listed here (search, glob, web lookups, todo lists…) find nothing.
 */
export function claudeFindings(toolName: string, input: Record<string, unknown>, cwd: string): Finding[] {
  const where = { cwd };
  const str = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : "");
  switch (toolName) {
    case "Bash":
    case "PowerShell": {
      const command = str("command");
      return command ? [...dangerousCommand(command, where), ...outwardCommand(command), ...shellWrites(command, where), ...secretCommand(command)] : [];
    }
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit": {
      const p = str("file_path") || str("notebook_path");
      return p ? editFindings(p, where) : [];
    }
    case "Read": {
      const p = str("file_path");
      return p ? secretRead(p) : [];
    }
    default:
      return [];
  }
}

/** One line for the person: what Claude wants to do. */
export function claudeDetail(toolName: string, input: Record<string, unknown>): string {
  const v = input.command ?? input.file_path ?? input.notebook_path ?? input.url ?? input.pattern ?? "";
  return `${toolName}${typeof v === "string" && v ? `: ${v.length > 300 ? `${v.slice(0, 300)}…` : v}` : ""}`;
}
