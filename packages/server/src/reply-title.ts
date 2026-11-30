// Title metadata travels with the first answer so it uses the same model turn.
// The CASM transcript and its live preview only show the answer itself.
function titleMarker(agentId: string) {
  return "[CASM-TITLE " + agentId + "]";
}

export function titleInstructions(agentId: string) {
  return "The CASM chat has a provisional title. When you finish the first user request, write your normal final answer. " +
    "Then append a separate last line beginning with " + titleMarker(agentId) + " followed by a space and a title. " +
    "Use 3 to 5 words in the user's language, capturing the topic of the request and answer. Use plain text and no ending punctuation. " +
    "Add this line only to the first final answer, without mentioning the title in the answer itself.";
}

export function splitReplyTitle(agentId: string, text: string): { text: string; title?: string } {
  const marker = titleMarker(agentId);
  const index = text.startsWith(marker) ? 0 : text.indexOf("\n" + marker) + 1;
  if (!text.startsWith(marker, index)) return { text };

  const end = text.indexOf("\n", index);
  const title = text.slice(index + marker.length, end < 0 ? undefined : end).trim();
  const before = text.slice(0, index).trimEnd();
  const after = end < 0 ? "" : text.slice(end + 1);
  const words = title.split(/\s+/u).length;
  const valid = !after.trim() && title.length <= 70 && words >= 3 && words <= 5 && /\p{L}/u.test(title);
  // Only a valid trailing title line is metadata; anything else stays as written.
  return valid ? { text: before, title } : { text };
}

export class ReplyTitle {
  private readonly agentId: string;
  private readonly prefix: string;
  private tail = "";
  private atStart = true;
  private hidden = false;

  constructor(agentId: string) {
    this.agentId = agentId;
    this.prefix = "\n" + titleMarker(agentId);
  }

  delta(chunk: string) {
    if (this.hidden) return "";
    const initial = this.atStart;
    const combined = (initial ? "\n" : "") + this.tail + chunk;
    const marker = combined.indexOf(this.prefix);
    if (marker >= 0) {
      this.hidden = true;
      return combined.slice(initial ? 1 : 0, marker);
    }
    // Keep a possible partial marker until the next chunk tells us what it is.
    let length = Math.min(this.prefix.length - 1, combined.length);
    while (length && !this.prefix.startsWith(combined.slice(-length))) length--;
    const end = combined.length - length;
    this.atStart = initial && end === 0;
    this.tail = combined.slice(this.atStart ? 1 : end);
    return combined.slice(initial ? 1 : 0, end);
  }

  finish(text: string) {
    this.reset();
    return splitReplyTitle(this.agentId, text);
  }

  reset() {
    this.tail = "";
    this.atStart = true;
    this.hidden = false;
  }
}
