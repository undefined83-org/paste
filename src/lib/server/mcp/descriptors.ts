// The MCP tool list (Go: toolDescriptors in internal/mcp/tools.go).
// Clients cache these, so names, descriptions and schemas are verbatim.
// Plain objects marshal as Go maps (keys sorted) via goMarshal; the tool
// order is the Go slice order. test/fixtures/mcp-tools-list.go.json is the
// golden capture from the Go server.

export function toolDescriptors(): Record<string, unknown>[] {
  const expiryEnum = ['1h', '1d', '7d', '30d', '90d', 'permanent'];
  const visibilityEnum = ['public', 'unlisted', 'private'];
  const visibilityDesc =
    'Public listed on /pastes; unlisted reachable only by short link (default); private visible only to the owner.';
  const slugDesc =
    "Optional custom short-link slug. 3–40 lowercase letters, digits, hyphens; " +
    "can't start/end with a hyphen or be all digits. Omit to auto-generate an 8-char ID.";
  // Password protection (paste#13), independent of visibility.
  const passwordDesc =
    'Optional password. Visitors then need it to see anything of the paste ' +
    '(view page, raw/download URLs, attachments, get_paste). Off by default; ' +
    'only a slow hash is stored, so it cannot be read back. A protected link is useless without its password: ' +
    'always send the password together with the link, in the same private message. ' +
    'Leave it off for anything shown inline (feeds, issues, newsletters).';
  const generateDesc =
    'Set true to protect the paste with a generated four-word passphrase instead of `password`. ' +
    'The passphrase is returned once in this result (`password`) and is not stored; ' +
    'always send it together with the link, in the same private message.';
  const readPasswordDesc = 'Password of a password-protected paste (not needed by its owner).';
  const pw = { password: { type: 'string', description: passwordDesc }, generate_password: { type: 'boolean', description: generateDesc } };
  const maxViews = {
    max_views: {
      type: 'integer',
      minimum: 1,
      maximum: 100,
      description:
        'Optional view limit (1–100). Deletes the paste permanently after this many opens ' +
        '(1 = burn after reading).',
    },
  };
  const protectNote = ' Optionally password-protect it with `password` or `generate_password`.';

  return [
    {
      name: 'upload_text',
      description: 'Upload text content (logs, code, markdown, etc.) and return a shareable URL.' + protectNote,
      inputSchema: {
        type: 'object',
        properties: {
          content: { type: 'string', description: 'Text content' },
          live: {
            type: 'boolean',
            description:
              'Opt in to isolated interactive HTML documents and html live Markdown fences. ' +
              'Off by default. Result live_status reports site_disabled or refusal; source still publishes.',
          },
          filename: { type: 'string', description: 'Optional filename hint' },
          language: { type: 'string', description: 'Syntax language hint, e.g. go, js, log' },
          visibility: { type: 'string', enum: visibilityEnum, description: visibilityDesc },
          slug: { type: 'string', description: slugDesc },
          expires_in: { type: 'string', enum: expiryEnum, description: 'Default 90d' },
          ...maxViews,
          ...pw,
        },
        required: ['content'],
      },
    },
    {
      name: 'upload_image',
      description:
        'Upload an image (PNG, JPEG, GIF, WebP, screenshot) and return a viewable URL. content must be base64-encoded.' + protectNote,
      inputSchema: {
        type: 'object',
        properties: {
          content: { type: 'string', description: 'Base64-encoded image bytes' },
          filename: { type: 'string' },
          content_type: { type: 'string', description: 'Override sniffed MIME type' },
          visibility: { type: 'string', enum: visibilityEnum, description: visibilityDesc },
          slug: { type: 'string', description: slugDesc },
          expires_in: { type: 'string', enum: expiryEnum, description: 'Default 90d' },
          ...maxViews,
          ...pw,
        },
        required: ['content'],
      },
    },
    {
      name: 'upload_video',
      description:
        'Upload a video (MP4, WebM, MOV) and return a viewable URL. The view page renders a full-screen <video> player. ' +
        'content must be base64-encoded, which adds a third to the size that counts against the request limit.' +
        protectNote,
      inputSchema: {
        type: 'object',
        properties: {
          content: { type: 'string', description: 'Base64-encoded video bytes' },
          filename: { type: 'string', description: 'Optional filename hint, e.g. screen-recording.mp4' },
          content_type: { type: 'string', description: 'Override sniffed MIME type (e.g. video/mp4)' },
          visibility: { type: 'string', enum: visibilityEnum, description: visibilityDesc },
          slug: { type: 'string', description: slugDesc },
          expires_in: { type: 'string', enum: expiryEnum, description: 'Default 90d' },
          ...maxViews,
          ...pw,
        },
        required: ['content'],
      },
    },
    {
      name: 'upload_file',
      description: 'Upload an arbitrary file (base64-encoded) and return a download URL.' + protectNote,
      inputSchema: {
        type: 'object',
        properties: {
          content: { type: 'string', description: 'Base64-encoded bytes' },
          filename: { type: 'string' },
          content_type: { type: 'string' },
          visibility: { type: 'string', enum: visibilityEnum, description: visibilityDesc },
          slug: { type: 'string', description: slugDesc },
          expires_in: { type: 'string', enum: expiryEnum, description: 'Default 90d' },
          ...maxViews,
          ...pw,
        },
        required: ['content', 'filename'],
      },
    },
    {
      name: 'get_paste',
      description:
        'Retrieve paste metadata, and inline text content if small. Returns URL, size, kind, protected, etc. ' +
        'A password-protected paste needs `password` unless you own it.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Paste ID (8 chars)' },
          password: { type: 'string', description: readPasswordDesc },
          start_line: {
            type: 'integer',
            minimum: 1,
            description: 'Optional 1-based start line for reading a bounded text slice.',
          },
          end_line: {
            type: 'integer',
            minimum: 1,
            description: 'Optional 1-based inclusive end line for reading a bounded text slice.',
          },
          include_attachments: {
            type: 'boolean',
            description: 'When true, include the paste attachment summary array in structuredContent.',
          },
        },
        required: ['id'],
      },
    },
    {
      name: 'list_pastes',
      description: "List the caller's recent pastes, newest first.",
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
          cursor: { type: 'string', description: 'Opaque pagination cursor from a previous list_pastes response.' },
          kind: {
            type: 'string',
            enum: ['text', 'image', 'video', 'file'],
            description: 'Filter your own pastes by kind.',
          },
          visibility: { type: 'string', enum: visibilityEnum, description: 'Filter your own pastes by visibility.' },
        },
      },
    },
    {
      name: 'delete_paste',
      description: 'Delete a paste by ID. The caller must own it.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
        },
        required: ['id'],
      },
    },
    {
      name: 'update_paste',
      description:
        'Update a paste you own at the same URL: replace text content (text pastes) and/or change filename, ' +
        'language, live flag, visibility, expiry, or password. Omitted fields are unchanged; ' +
        'pass password="" to remove password protection.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Paste ID or slug' },
          content: { type: 'string', description: 'Optional new text content (text pastes only; replaces the old)' },
          live: {
            type: 'boolean',
            description:
              'Enable or disable interactive pages. Omit to retain the saved flag. ' +
              'Result live_status reports current availability.',
          },
          filename: { type: 'string', description: 'Optional new filename' },
          language: { type: 'string', description: 'Optional new syntax language hint' },
          visibility: { type: 'string', enum: visibilityEnum, description: visibilityDesc },
          expires_in: {
            type: 'string',
            enum: expiryEnum,
            description: 'New expiry duration from now (1h, 1d, 7d, 30d, 90d, duration, or permanent).',
          },
          ...pw,
        },
        required: ['id'],
      },
    },
    {
      name: 'add_attachment',
      description:
        'Attach a file (image, log snippet, etc.) to an existing paste so a single markdown report can reference multiple inline images. ' +
        'Reference the attachment from the markdown body with `![alt](attachment://NAME)` or `[label](attachment://NAME)`; the renderer rewrites those URLs to the served path. ' +
        "Caller must own the paste. Any number of attachments; names must match [a-z0-9][a-z0-9._-]* (e.g. 'screenshot-1.png').",
      inputSchema: {
        type: 'object',
        properties: {
          paste_id: { type: 'string', description: 'Target paste ID' },
          name: {
            type: 'string',
            description: 'Attachment name — also used as the filename and the `attachment://` reference. Lowercase, 1-128 chars.',
          },
          content: { type: 'string', description: 'Base64-encoded bytes.' },
          content_type: { type: 'string', description: 'Override sniffed MIME type' },
        },
        required: ['paste_id', 'name', 'content'],
      },
    },
    {
      name: 'list_attachments',
      description:
        'List the attachments on a paste. Returns name, size, content type, and the served URL for each. ' +
        'A password-protected paste needs `password` unless you own it.',
      inputSchema: {
        type: 'object',
        properties: {
          paste_id: { type: 'string' },
          password: { type: 'string', description: readPasswordDesc },
        },
        required: ['paste_id'],
      },
    },
    {
      name: 'delete_attachment',
      description: 'Remove a named attachment from a paste. Caller must own the paste.',
      inputSchema: {
        type: 'object',
        properties: {
          paste_id: { type: 'string' },
          name: { type: 'string' },
        },
        required: ['paste_id', 'name'],
      },
    },
    {
      name: 'convert',
      description:
        "Convert a paste's file or one of its attachments to another format " +
        '(image: jpeg, png, webp; audio: mp3, aac, opus, flac, wav; video: h264, mp4 from GIF, gif from short MP4; ' +
        'GET /api/convert/formats lists what this server offers). The result is added as a new attachment. ' +
        'Caller must own the paste. Returns the job; poll convert_status.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          source: { type: 'string', description: "Attachment name; empty or omitted = the paste's own file" },
          to: { type: 'string', description: 'Target format id, e.g. jpeg, mp3, gif' },
        },
        required: ['id', 'to'],
      },
    },
    {
      name: 'convert_status',
      description: 'Where a conversion job stands: queued (with position), running (progress 0..1), done (with the output attachment), failed or cancelled.',
      inputSchema: {
        type: 'object',
        properties: {
          job_id: { type: 'string' },
        },
        required: ['job_id'],
      },
    },
    {
      name: 'convert_cancel',
      description: 'Cancel a queued or running conversion job. A cancelled job writes nothing.',
      inputSchema: {
        type: 'object',
        properties: {
          job_id: { type: 'string' },
        },
        required: ['job_id'],
      },
    },
  ];
}
