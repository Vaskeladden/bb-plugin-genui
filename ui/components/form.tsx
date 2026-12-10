import { useContext } from "react";
import { InFormContext, useBallot } from "../ballot";
import { RenderNodes } from "../render";
import { InNextMoveContext, NodeKeyContext } from "../runtime";
import { nodes, type Props } from "../values";

/**
 * Disabled fields keep their values legible: no UA graying (Safari dims
 * disabled text fields and fills their text gray) and no pointer cursor.
 */
const READ_ONLY =
  "[&_:disabled]:cursor-default [&_input:disabled]:opacity-100 [&_select:disabled]:opacity-100 [&_textarea:disabled]:opacity-100 [&_input:disabled]:[-webkit-text-fill-color:currentColor] [&_textarea:disabled]:[-webkit-text-fill-color:currentColor]";

/**
 * A questionnaire: fields stacked like a Stack, answered together with the
 * block's one Send (questionnaire.tsx). Once sent, or once the thread moved
 * on, they stay visible read-only.
 */
export function Form({ props }: { props: Props }) {
  const ballot = useBallot();
  const inNextMove = useContext(InNextMoveContext);
  const question = useContext(NodeKeyContext);
  return (
    <fieldset
      data-genui-question={question}
      disabled={ballot?.locked === true}
      className={`m-0 flex min-w-0 flex-col ${inNextMove ? "gap-3" : "gap-4"} border-0 p-0 ${READ_ONLY} ${ballot?.locked ? "opacity-80" : ""}`}
    >
      <InFormContext value={true}>
        <RenderNodes nodes={nodes(props.children)} />
      </InFormContext>
    </fieldset>
  );
}
