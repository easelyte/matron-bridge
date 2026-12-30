import { z } from 'zod';
import { PEOPLE_CHAT_ASK_TOOLS } from './foreign-turn.js';

// The people chat agent's whole tool set: Claude gets it from ask-user.js,
// Codex from lib/people-chat-codex.js.
const TOOLS = {
  agent_chat_send: ['Post in this chat. Both people can read it. By default it answers your person.', {
    room_id: z.string().describe('This chat’s room ID from the turn'),
    message: z.string().describe('The text to send'),
    for_other_person: z.boolean().optional().describe('True only when your person asked you to tell or ask the other person this. It notifies them.'),
  }],
  agent_chat_read: ['Read recent messages in this chat.', {
    room_id: z.string().describe('This chat’s room ID from the turn'),
    limit: z.number().int().min(1).max(50).optional(),
    before_seq: z.number().int().positive().optional().describe('Read messages before this sequence. Use the cursor from the previous page.'),
  }],
  foreign_notice: ['Tell your person something about this chat with a read-only card.', {
    text: z.string().min(1).max(2000),
  }],
  foreign_action_request: ['Pass on a request to your person. They can ask their Coordinator about it.', {
    what: z.string().min(1).max(2000),
    why: z.string().min(1).max(2000),
  }],
};

export const PEOPLE_CHAT_TOOLS = PEOPLE_CHAT_ASK_TOOLS.map(name => {
  const [description, schema] = TOOLS[name];
  return { name, description, schema };
});

export function peopleChatToolSpecs() {
  return PEOPLE_CHAT_TOOLS.map(({ name, description, schema }) => {
    const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(z.strictObject(schema));
    return { type: 'function', name, description, inputSchema };
  });
}

// The checked arguments, or null when they don't fit the tool.
export function parsePeopleChatToolInput(name, input) {
  const tool = PEOPLE_CHAT_TOOLS.find(entry => entry.name === name);
  const parsed = tool && z.strictObject(tool.schema).safeParse(input);
  return parsed?.success ? parsed.data : null;
}
