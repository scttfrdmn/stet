/** What `stet <argv>` should do. */
export type CliAction =
	| { kind: "help" }
	| { kind: "version" }
	| { kind: "command"; command: string; args: string[] };

/**
 * Only a leading `--help`/`-h`/`help` or `--version`/`-v`/`version` (or no
 * arguments) is stet's own. Everything after the command word belongs to
 * the command and is passed on verbatim, flags and their values included,
 * so `stet setup --region us-west-2` runs `burst-core setup --region us-west-2`.
 */
export function parseCli(argv: string[]): CliAction {
	const [first, ...rest] = argv;
	if (
		first === undefined ||
		first === "--help" ||
		first === "-h" ||
		first === "help"
	) {
		return { kind: "help" };
	}
	if (first === "--version" || first === "-v" || first === "version") {
		return { kind: "version" };
	}
	return { kind: "command", command: first, args: rest };
}
