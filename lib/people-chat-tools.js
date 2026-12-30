import { z } from 'zod';
import { peopleChatAskTools } from './foreign-turn.js';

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
  chat_work_start: ['Hand your person’s message to a work session of their own. It gets their exact words and answers only them. You pass numbers and IDs, never words.', {
    room_id: z.string().describe('This chat’s room ID from the turn'),
    item: z.number().int().positive().optional().describe('The number of the mission item it is about, from chat_mission_read. Leave it out if none fits.'),
    quote_seqs: z.array(z.number().int().positive()).max(5).optional().describe('Numbers of earlier messages your person wrote that the request depends on'),
    peer_seqs: z.array(z.number().int().positive()).max(5).optional().describe('Numbers of messages the other person typed that the request depends on. Your person decides on a card whether they are passed on.'),
    work_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional().describe('An open request this message answers or continues'),
  }],
  chat_mission_read: ['Read the mission this chat is linked to, as both people see it. Without item: its items, milestones and open requests. With item: that item and its comments.', {
    room_id: z.string().describe('This chat’s room ID from the turn'),
    item: z.number().int().positive().optional().describe('An item number'),
  }],
};

export const peopleChatTools = scope => peopleChatAskTools(scope).map(name => {
  const [description, schema] = TOOLS[name];
  return { name, description, schema };
});

export function peopleChatToolSpecs(scope) {
  return peopleChatTools(scope).map(({ name, description, schema }) => {
    const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(z.strictObject(schema));
    return { type: 'function', name, description, inputSchema };
  });
}

// The checked arguments, or null when they don't fit the tool.
export function parsePeopleChatToolInput(name, input) {
  const parsed = Object.hasOwn(TOOLS, name) && z.strictObject(TOOLS[name][1]).safeParse(input);
  return parsed?.success ? parsed.data : null;
}
