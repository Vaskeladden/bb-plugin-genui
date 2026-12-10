/** What a stored `::ui` keeps its picks and answer under: the same in the reply and in Your next move. */
export const storedStateKey = (id: string, messageId: string): string => `bb.genui.state:${id}@${messageId}`;
