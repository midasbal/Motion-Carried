import { Link } from "../../router.js";
import "./back-link.css";

/**
 * BackLink (back-link.css): the way back to the treasury a page belongs to, above its title. It
 * names the treasury by its label when this browser knows one, and always by the ends of its
 * address, so the person knows which treasury they are in before they read anything else.
 */
export function BackLink({
  address,
  name,
  to,
}: {
  readonly address: string;
  /** The treasury's own name, when known ("the example treasury", a name kept in this browser). */
  readonly name?: string;
  /** Where it leads; the treasury's page by default. */
  readonly to?: string;
}) {
  const ends = `${address.slice(0, 5)}...${address.slice(-5)}`;
  return (
    <Link className="bl" href={to ?? `/treasury/${address}`}>
      <svg className="bl-arrow" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
        <path d="M10.2 6H1.8M5.4 2.4 1.8 6l3.6 3.6" />
      </svg>
      <span>
        Back to {name ?? "the treasury"} <code className="bl-id">{ends}</code>
      </span>
    </Link>
  );
}
