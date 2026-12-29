// The words a message uses for the inputs of a command. On the command line an input is a flag
// (`--every 30d`); on a page it is a field with its own label. One message builder serves both: it is
// given the vocabulary, and the command line's text is the text it has always printed, character for
// character.

export type Vocabulary = "command-line" | "web";

/** What the page calls the input a flag stands for. */
const PAGE_NAMES: Readonly<Record<string, string>> = {
  "--token": "the Token field",
  "--to": "the Payee field",
  "--amount": "the amount",
  "--every": "Least time between two payments",
  "--payments": "Number of payments",
  "--first": "the first payment's date",
  "--first-in": "the length of time until the first payment",
  "--ends-days": "the end in days",
  "--ends-ledger": "the end ledger",
  "--rule": "the rule",
  "--threshold": "the approvals a rule needs after the change",
  "--until-days": "the number of days until the end",
  "--until-ledger": "the end ledger",
  "--none": "no end",
};

/** The name of an input where the words are shown: the flag itself on the command line, the field's name on a page. */
export function inputName(vocabulary: Vocabulary, flag: string): string {
  return vocabulary === "web" ? (PAGE_NAMES[flag] ?? flag) : flag;
}

/** One sentence in the words of the place it is shown: the command line's text exactly as it was, or the page's. */
export function say(vocabulary: Vocabulary, commandLine: string, page: string): string {
  return vocabulary === "web" ? page : commandLine;
}
