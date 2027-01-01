/**
 * The kit: every part the designed surfaces (the landing, the header, the foot, the guide bar, Verify
 * and the missing page) are built from, each with one stylesheet that reads only design/tokens.css.
 *
 *   Button, ButtonLink, Arrow   kit/button.css, with press.css and press.ts for the stamp's physics
 *   Card                        cards.css
 *   DocsFrame, DocsHead, DocsSection, DocsRelated, DocsPager, Diagram, CodeBlock, Callout, Stat, StatRow
 *                               kit/docs-frame.css, docs-topic.css, diagram.css, code-block.css, callout.css, stat.css
 *   Sheet (with its Tab)        sheet.css
 *   SectionHead                 sections/base.css (the head)
 *   Note, Underline             marks.css
 *   Figure, Tick                count.css
 *   Stamp                       kit/stamp.css
 *   Index, IndexRow             kit/index-row.css
 *   TextLink                    kit/text-link.css
 *   Notice                      kit/notice.css
 *   TextField, FileField        kit/field.css
 *   Disclosure                  kit/disclosure.css
 *
 * The app pages' parts, each with its own stylesheet of the same name in kit/:
 *
 *   Page, PageHead, PageSection       the frame: container, twelve columns, head, main and side
 *   BackLink, Steps, Lifecycle        where a person is: the treasury, the step, the proposal's stage
 *   Confirmation, ToastProvider       results: in place, and in the corner when it lands later
 *   Checkbox, RadioGroup, Select      choices
 *   AmountField, AddressField         a number with its unit, a Stellar address checked as typed
 *   FieldHelp, FieldError             the lines under a field
 *   Amount, ShortId, KeyValue         a sum, a long id by its ends with Copy, facts by name
 *   Ledger, Timeline, ApprovalSlots   rows, what happened in order, who approved
 *   EmptyState, Placeholder           nothing to list, and the shape of what is being read
 *   ConfirmStep, Asks                 the last look before an action that signs, sends or spends
 *   Tabs                              a few views of one thing
 *
 * The older parts keep their files where they were (a round deletes only the files it made); this
 * index is where a surface takes them from.
 */

export { Count as Figure, Tick } from "../count.js";
export { Key as Underline, Note } from "../marks.js";
export { SectionHead } from "../sections/head.js";
export { Sheet } from "../sheet.js";
export { AddressField } from "./address-field.js";
export { Amount } from "./amount.js";
export { AmountField } from "./amount-field.js";
export { type Approval, ApprovalSlots } from "./approval-slots.js";
export { BackLink } from "./back-link.js";
export { Arrow, Button, ButtonLink } from "./button.js";
export { Callout, type CalloutTone } from "./callout.js";
export { Card } from "./card.js";
export { Checkbox, RadioGroup, type RadioOption } from "./choice.js";
export { CodeBlock } from "./code-block.js";
export { ASK_WORDS, type Ask, Asks, ConfirmStep } from "./confirm-step.js";
export { Confirmation } from "./confirmation.js";
export { Diagram } from "./diagram.js";
export { Disclosure } from "./disclosure.js";
export { DocsFrame, type DocsIndexGroup, type DocsPart } from "./docs-frame.js";
export {
  DocsHead,
  type DocsLinkTarget,
  DocsPager,
  DocsRelated,
  DocsSection,
  DocsTable,
} from "./docs-topic.js";
export { EmptyState } from "./empty-state.js";
export { FileField, TextField } from "./field.js";
export { FieldError, FieldHelp } from "./field-note.js";
export { Index, IndexRow } from "./index-row.js";
export { KeyValue } from "./key-value.js";
export { Ledger, type LedgerColumn } from "./ledger.js";
export { Lifecycle } from "./lifecycle.js";
export { Notice } from "./notice.js";
export { Page, PageHead, PageSection, type PageTone } from "./page.js";
export { Placeholder } from "./placeholder.js";
export { Select } from "./select.js";
export { ShortId } from "./short-id.js";
export { Stamp } from "./stamp.js";
export { Stat, StatRow } from "./stat.js";
export { type Step, Steps } from "./steps.js";
export { type TabItem, Tabs } from "./tabs.js";
export { TextLink } from "./text-link.js";
export { Timeline, type TimelineItem } from "./timeline.js";
export { TOAST_STAYS_MS, type ToastInput, ToastProvider, useToast } from "./toast.js";
export {
  addressProblem,
  amountProblem,
  fromStroops,
  grouped,
  type Stage,
  shortOf,
  stageOf,
} from "./values.js";
