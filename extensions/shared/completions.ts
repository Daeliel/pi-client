/**
 * Suggestions while typing a command's arguments: `/guard ` offers off, on, strict, log; `/guard strict `
 * offers on, off. Each word maps to a description and, optionally, the words that may follow it.
 */

export interface Word {
  description: string;
  next?: Record<string, string>;
}

export interface Completion {
  value: string;
  label: string;
  description?: string;
}

export function wordCompletions(words: Record<string, Word>): (prefix: string) => Completion[] | null {
  return (prefix: string) => {
    const parts = prefix.trimStart().split(/\s+/);
    if (parts.length <= 1) {
      const cur = (parts[0] ?? "").toLowerCase();
      const out = Object.entries(words)
        .filter(([w]) => w.startsWith(cur))
        .map(([w, d]) => ({ value: d.next ? `${w} ` : w, label: w, description: d.description }));
      return out.length ? out : null;
    }
    if (parts.length === 2) {
      const next = words[parts[0]!.toLowerCase()]?.next;
      if (!next) return null;
      const cur = parts[1]!.toLowerCase();
      const out = Object.entries(next)
        .filter(([w]) => w.startsWith(cur))
        .map(([w, description]) => ({ value: `${parts[0]} ${w}`, label: w, description }));
      return out.length ? out : null;
    }
    return null;
  };
}
