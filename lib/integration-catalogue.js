// The claude.ai services with a reviewed tool list. `name` is the one claude.ai
// shows: Claude names the server after it, and the gate matches that exactly.
export const integrationCatalogue = new Map([
  ['gmail', {
    name: 'Gmail',
    read: new Set(['get_draft', 'get_message', 'get_thread', 'list_drafts', 'list_labels', 'search_threads']),
    write: new Set([
      'apply_sensitive_message_label', 'apply_sensitive_thread_label', 'create_draft', 'create_label',
      'delete_draft', 'delete_label', 'forward', 'label_message', 'label_thread', 'mark_message_spam',
      'mark_thread_spam', 'reply', 'send_message', 'trash_message', 'trash_thread', 'unlabel_message',
      'unlabel_thread', 'unmark_message_spam', 'unmark_thread_spam', 'untrash_message', 'untrash_thread',
      'update_draft', 'update_label', 'update_message_labels',
    ]),
  }],
  ['google_calendar', {
    name: 'Google Calendar',
    read: new Set(['get_event', 'list_calendars', 'list_events', 'search_events', 'suggest_time']),
    write: new Set(['create_event', 'delete_event', 'respond_to_event', 'update_event']),
  }],
  ['google_drive', {
    name: 'Google Drive',
    read: new Set([
      'download_file_content', 'get_file_metadata', 'get_file_permissions', 'get_shared_drive_metadata',
      'list_file_revisions', 'list_recent_files', 'list_shared_drives', 'read_file_content', 'search_files',
    ]),
    write: new Set(['copy_file', 'create_file', 'request_access', 'share_file', 'trash_file', 'update_file']),
  }],
]);

// What a service's allowed tools can do: 'read', 'write', or 'unknown' without a
// reviewed list.
export function serviceAccess(id, allowed) {
  const catalogue = integrationCatalogue.get(id);
  if (allowed.some((tool) => catalogue?.write.has(tool))) return 'write';
  return allowed.every((tool) => catalogue?.read.has(tool)) ? 'read' : 'unknown';
}
