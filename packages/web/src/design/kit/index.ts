/**
 * The kit: every part the designed surfaces (the landing, the header, the foot, the guide bar, Verify
 * and the missing page) are built from, each with one stylesheet that reads only design/tokens.css.
 *
 *   Button, ButtonLink, Arrow   kit/button.css, with press.css and press.ts for the stamp's physics
 *   Card                        cards.css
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
 * The older parts keep their files where they were (a round deletes only the files it made); this
 * index is where a surface takes them from.
 */

export { Count as Figure, Tick } from "../count.js";
export { Key as Underline, Note } from "../marks.js";
export { SectionHead } from "../sections/head.js";
export { Sheet } from "../sheet.js";
export { Arrow, Button, ButtonLink } from "./button.js";
export { Card } from "./card.js";
export { Disclosure } from "./disclosure.js";
export { FileField, TextField } from "./field.js";
export { Index, IndexRow } from "./index-row.js";
export { Notice } from "./notice.js";
export { Stamp } from "./stamp.js";
export { TextLink } from "./text-link.js";
