/** Splits the <thinking>/<think> blocks some providers embed in a reply's text (DeepSeek V3 Pro, z.ai) from its prose. */
export function extractInlineThinking(text: string): { thinking: string | null; content: string } {
  const blocks: string[] = [];
  const cleaned = text.replace(/<(?:thinking|think)>([\s\S]*?)<\/(?:thinking|think)>\s*/g, (_, block) => { blocks.push(block); return ""; });
  return { thinking: blocks.length ? blocks.join("\n") : null, content: cleaned };
}
