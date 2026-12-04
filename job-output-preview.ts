import { wrapTextWithAnsi } from "@earendil-works/pi-tui";

// Renders output like a terminal would: a bare \r rewrites the line (progress bars), tabs become spaces.
// `tail`: only the last that many output lines are wrapped, since a line takes at least one row; a pane shows no more.
export function terminalLines(output: string, width: number, tail = Infinity): string[] {
	let text = output.replace(/\r\n/g, "\n");
	if (text.endsWith("\n")) text = text.slice(0, -1);
	// `start` moves to the beginning of one earlier line per pass; `end` is the newline that ends the line before it.
	let start = text.length, end = text.length;
	for (let seen = 0; seen < tail && start > 0; seen++) {
		const newline = end > 0 ? text.lastIndexOf("\n", end - 1) : -1;
		start = newline + 1;
		end = newline;
		if (newline < 0) break;
	}
	const lines = text.slice(start).split("\n");
	return lines.flatMap((line) => {
		const visible = (line.split("\r").filter(Boolean).at(-1) ?? "").replace(/\t/g, "    ");
		return visible ? wrapTextWithAnsi(visible, width) : [""];
	});
}

// scroll counts lines up from the bottom; 0 follows new output.
export function tailWindow(lines: string[], height: number, scroll: number): { lines: string[]; scroll: number } {
	const clamped = Math.max(0, Math.min(scroll, lines.length - height));
	const end = lines.length - clamped;
	return { lines: lines.slice(Math.max(0, end - height), end), scroll: clamped };
}
