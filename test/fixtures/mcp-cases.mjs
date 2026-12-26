// The request sequence replayed against the Go server (capture-mcp-go.mjs)
// and the TS port (src/lib/server/mcp/conformance.test.ts). Order matters:
// later cases read pastes earlier ones created. list_pastes in open mode
// with an anonymous caller lists every owner's pastes (OwnerID "" = no filter). All uploads use slugs so
// ids are deterministic; timestamps are normalised by the test.

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);

const rpc = (id, method, params) => {
  const o = { jsonrpc: '2.0', id, method };
  if (params !== undefined) o.params = params;
  return JSON.stringify(o);
};
const call = (id, name, args) => rpc(id, 'tools/call', args === undefined ? { name } : { name, arguments: args });

export function cases() {
  const c = [];
  const add = (name, body, opts = {}) => c.push({ name, body, auth: true, ...opts });

  // --- lifecycle / transport
  add('initialize', rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }));
  add('initialize old protocol', rpc(2, 'initialize', { protocolVersion: '2024-11-05' }));
  add('ping', rpc(3, 'ping'));
  add('tools/list', rpc(4, 'tools/list'));
  add('tools/list with params', rpc(5, 'tools/list', { cursor: 'x' }));
  add('notification initialized', '{"jsonrpc":"2.0","method":"notifications/initialized"}');
  add('notification with null id', '{"jsonrpc":"2.0","id":null,"method":"ping"}');
  add('initialized with id', rpc(7, 'notifications/initialized'));
  add('cancelled with id', rpc(8, 'notifications/cancelled', { requestId: 1 }));
  add('unknown method', rpc(9, 'resources/list'));
  add('unknown method case', rpc(10, 'INITIALIZE'));
  add('unknown notification', '{"jsonrpc":"2.0","method":"notifications/whatever"}');
  add('missing method with id', '{"jsonrpc":"2.0","id":11}');
  add('id string', rpc('abc', 'ping'));
  add('id html', rpc('a<b>&c\u2028', 'ping'));
  add('id object spaced', '{"jsonrpc":"2.0","id":{ "a" : [1, 2 ,"x y"] },"method":"ping"}');
  add('id float', '{"jsonrpc":"2.0","id":1.50,"method":"ping"}');
  add('id negative zero exp', '{"jsonrpc":"2.0","id":-0e+1,"method":"ping"}');
  add('id true', '{"jsonrpc":"2.0","id":true,"method":"ping"}');
  add('id empty array', '{"jsonrpc":"2.0","id":[],"method":"ping"}');
  add('case-insensitive envelope', '{"JSONRPC":"2.0","ID":12,"Method":"ping"}');
  add('duplicate method last wins', '{"jsonrpc":"2.0","id":13,"method":"nope","method":"ping"}');
  add('leading whitespace', ' \r\n\t{"jsonrpc":"2.0","id":14,"method":"ping"}\n\n');

  // --- batches
  add('batch', '[' + rpc(20, 'ping') + ',{"jsonrpc":"2.0","method":"notifications/initialized"},' + rpc(21, 'initialize') + ']');
  add('batch all notifications', '[{"jsonrpc":"2.0","method":"notifications/initialized"},{"jsonrpc":"2.0","method":"notifications/progress"}]');
  add('batch empty', '[]');
  add('batch null element', '[null]');
  add('batch bad element', '[' + rpc(22, 'ping') + ',1]');
  add('batch element type error', '[{"id":1,"method":["x"]}]');
  add('batch leading space', '  [' + rpc(23, 'ping') + ']');
  add('batch syntax error', '[' + rpc(24, 'ping') + ',]');

  // --- parse errors
  add('empty body', '');
  add('whitespace body', ' \n\t ');
  add('truncated object', '{');
  add('missing value', '{"a":}');
  add('bad literal', 'nul');
  add('bad literal true', 'trve');
  add('string body', '"x"');
  add('number body', '123');
  add('null body', 'null');
  add('method number', '{"jsonrpc":"2.0","id":1,"method":5}');
  add('method object', '{"jsonrpc":"2.0","id":1,"method":{}}');
  add('jsonrpc bool', '{"jsonrpc":true,"id":1,"method":"ping"}');
  add('trailing garbage', rpc(30, 'ping') + ' x');
  add('trailing garbage last byte', rpc(31, 'ping') + 'x');
  add('two values', rpc(32, 'ping') + rpc(33, 'ping'));
  add('control char in string', Buffer.from('{"jsonrpc":"2.0","id":1,"method":"pi\x01ng"}', 'latin1'));
  add('bad escape', '{"jsonrpc":"2.0","id":1,"method":"\\x"}');
  add('bad unicode escape', '{"jsonrpc":"2.0","id":1,"method":"\\u12G4"}');
  add('high byte outside string', Buffer.from([0x7b, 0xff, 0x7d]));
  add('single quote', "{'a':1}");
  add('bad number', '{"id":01}');
  add('bad exponent', '{"id":1e}');
  add('bad decimal', '{"id":1.}');
  add('object key not string', '{1:2}');
  add('missing colon', '{"a" 1}');
  add('missing comma', '{"a":1 "b":2}');
  add('array missing comma', '[1 2]');
  add('deep nesting', '['.repeat(10001) + ']'.repeat(10001));
  add('nesting ok', '{"jsonrpc":"2.0","id":34,"method":"ping","params":' + '['.repeat(500) + ']'.repeat(500) + '}');
  add('del char in string', Buffer.from('{"jsonrpc":"2.0","id":35,"method":"x\x7fy"}', 'latin1'));
  add('invalid utf8 method', Buffer.concat([Buffer.from('{"jsonrpc":"2.0","id":36,"method":"a'), Buffer.from([0xe2, 0x82, 0xff, 0xc0]), Buffer.from('"}')]));

  // --- tools/call envelope
  add('tools/call no params', rpc(40, 'tools/call'));
  add('tools/call params null', rpc(41, 'tools/call', null));
  add('tools/call params string', rpc(42, 'tools/call', 'x'));
  add('tools/call params array', rpc(43, 'tools/call', []));
  add('tools/call name number', rpc(44, 'tools/call', { name: 5 }));
  add('unknown tool', call(45, 'no_such_tool', {}));
  add('tool name case', call(46, 'UPLOAD_TEXT', { content: 'x' }));

  // --- upload_text
  add('upload_text', call(50, 'upload_text', { content: 'hello <mcp> & co\u2028 \u00e9 \ud83d\ude00\n', language: 'txt', visibility: 'public', slug: 'go-text-1' }));
  add('upload_text expiring', call(51, 'upload_text', { content: 'expiring', slug: 'go-text-exp', expires_in: '1H ' }));
  add('upload_text 30d private', call(52, 'upload_text', { content: 'private', slug: 'go-text-priv', expires_in: '30d', visibility: ' PRIVATE' }));
  add('upload_text filename png', call(53, 'upload_text', { content: 'not really', filename: 'a.png', slug: 'go-text-png' }));
  add('upload_text no arguments', call(54, 'upload_text'));
  add('upload_text arguments null', call(55, 'upload_text', null));
  add('upload_text arguments string', call(56, 'upload_text', 'x'));
  add('upload_text content number', call(57, 'upload_text', { content: 5 }));
  add('upload_text content object', call(58, 'upload_text', { content: { a: 1 } }));
  add('upload_text content array', call(59, 'upload_text', { content: [1] }));
  add('upload_text content bool', call(60, 'upload_text', { content: false }));
  add('upload_text content null', call(61, 'upload_text', { content: null }));
  add('upload_text content empty', call(62, 'upload_text', { content: '' }));
  add('upload_text two type errors', call(63, 'upload_text', { content: 1, slug: 2 }));
  add('upload_text bad visibility', call(64, 'upload_text', { content: 'x', visibility: 'bogus\t"\u00e9\u0001\u00a0' }));
  add('upload_text keys folded', '{"jsonrpc":"2.0","id":65,"method":"tools/call","params":{"NAME":"upload_text","Arguments":{"CONTENT":"folded","\u017flug":"go-text-fold"}}}');
  add('upload_text duplicate key', call(66, 'upload_text', { content: 'x' }).replace('"content":"x"', '"content":"first","slug":"go-text-dup","Content":"second"'));
  add('upload_text escaped key', '{"jsonrpc":"2.0","id":67,"method":"tools/call","params":{"name":"upload_text","arguments":{"con\\u0074ent":"esc\\n\\t\\"\\\\\\/\\b\\f\\r\\ud83d\\ude00\\ud800x\\udc00","slug":"go-text-esc"}}}');
  add('upload_text invalid utf8', Buffer.concat([
    Buffer.from('{"jsonrpc":"2.0","id":68,"method":"tools/call","params":{"name":"upload_text","arguments":{"slug":"go-text-bad8","content":"a'),
    Buffer.from([0xff, 0xe2, 0x82, 0x41, 0xed, 0xa0, 0x80, 0xf0, 0x9f, 0x98, 0x80, 0xc3]),
    Buffer.from('z"}}}'),
  ]));
  add('upload_text slug conflict', call(69, 'upload_text', { content: 'x', slug: 'go-text-1' }));
  add('upload_text bad slug', call(70, 'upload_text', { content: 'x', slug: 'AB' }));
  add('upload_text reserved slug', call(71, 'upload_text', { content: 'x', slug: 'mcp' }));
  add('upload_text digits slug', call(72, 'upload_text', { content: 'x', slug: '12345' }));
  add('upload_text bad expiry', call(73, 'upload_text', { content: 'x', expires_in: 'bogus' }));
  add('upload_text unknown fields', call(74, 'upload_text', { content: 'extra', slug: 'go-text-extra', whatever: { deep: [1, 2] } }));
  add('upload_text anonymous', call(75, 'upload_text', { content: 'anon', slug: 'go-text-anon' }), { auth: false });
  add('upload_text anonymous private', call(76, 'upload_text', { content: 'anonpriv', slug: 'go-text-anonpriv', visibility: 'private' }), { auth: false });
  add('upload_text as notification', '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"upload_text","arguments":{"content":"notif","slug":"go-text-notif"}}}');

  // --- binary uploads
  add('upload_image', call(80, 'upload_image', { content: PNG.toString('base64'), filename: 'x.png', slug: 'go-img-1' }));
  add('upload_image sniffed', call(81, 'upload_image', { content: PNG.toString('base64'), slug: 'go-img-2' }));
  add('upload_image not image', call(82, 'upload_image', { content: Buffer.from('plain words').toString('base64'), slug: 'go-img-3' }));
  add('upload_image content_type override', call(83, 'upload_image', { content: Buffer.from('plain').toString('base64'), content_type: 'image/x-custom', slug: 'go-img-4' }));
  add('upload_image no content', call(84, 'upload_image', { filename: 'x.png' }));
  add('upload_image bad base64', call(85, 'upload_image', { content: '!!!!' }));
  add('upload_image base64 raw url', call(86, 'upload_image', { content: Buffer.from([0xfb, 0xff, 0xbf, 0x01]).toString('base64url'), slug: 'go-img-rawurl' }));
  add('upload_image base64 padded url', call(87, 'upload_image', { content: Buffer.from([0xfb, 0xff, 0xbf, 0x01]).toString('base64').replace(/\+/g, '-').replace(/\//g, '_'), slug: 'go-img-padurl' }));
  add('upload_image base64 raw std', call(88, 'upload_image', { content: Buffer.from([0xfb, 0xff, 0x01]).toString('base64').slice(0, 3), slug: 'go-img-rawstd' }));
  add('upload_image base64 newlines', call(89, 'upload_image', { content: 'iVBO\r\nRw0K\nGgo=\n', slug: 'go-img-nl' }));
  add('upload_image base64 mixed alphabets', call(90, 'upload_image', { content: '+/-_' }));
  add('upload_image base64 bad padding', call(91, 'upload_image', { content: 'QQ=' }));
  add('upload_image base64 pad then data', call(92, 'upload_image', { content: 'QQ==QQ==' }));
  add('upload_image base64 len 1 mod 4', call(93, 'upload_image', { content: 'QUJDR' }));
  add('upload_image base64 triple pad', call(94, 'upload_image', { content: 'Q===' }));
  add('upload_image base64 nonzero trailing bits', call(95, 'upload_image', { content: 'QR==', slug: 'go-img-bits' }));
  add('upload_image base64 space', call(96, 'upload_image', { content: 'QUJD RA==' }));
  add('upload_image empty base64 decoded', call(97, 'upload_image', { content: '\n', slug: 'go-img-empty' }));
  add('upload_video', call(100, 'upload_video', { content: Buffer.from('fakevideo').toString('base64'), content_type: 'video/mp4', slug: 'go-vid-1', expires_in: 'permanent' }));
  add('upload_video not video', call(101, 'upload_video', { content: PNG.toString('base64'), slug: 'go-vid-2' }));
  add('upload_file', call(102, 'upload_file', { content: Buffer.from('%PDF-1.4 hi').toString('base64'), filename: 'doc.bin', slug: 'go-file-1', visibility: 'unlisted' }));
  add('upload_file no filename', call(103, 'upload_file', { content: 'QQ==' }));
  add('upload_file no content no filename', call(104, 'upload_file', {}));
  add('upload_file bad visibility', call(105, 'upload_file', { content: 'QQ==', filename: 'a', visibility: 'x' }));
  add('upload_file bad base64 before slug check', call(106, 'upload_file', { content: '*', filename: 'a', slug: 'go-text-1' }));
  add('upload_file slug conflict', call(107, 'upload_file', { content: 'QQ==', filename: 'a', slug: 'go-text-1' }));
  add('upload_file too big', call(108, 'upload_file', { content: Buffer.alloc(700 * 1024, 7).toString('base64'), filename: 'big.bin', slug: 'go-file-big' }));
  add('upload_text near limit', call(109, 'upload_text', { content: 'a'.repeat(1048576 - 200), slug: 'go-text-near' }));
  add('body over limit', call(110, 'upload_text', { content: 'a'.repeat(1048576), slug: 'go-text-over' }));

  // --- get_paste
  add('get_paste', call(120, 'get_paste', { id: 'go-text-1' }));
  add('get_paste escaped', call(121, 'get_paste', { id: 'go-text-esc' }));
  add('get_paste invalid utf8', call(122, 'get_paste', { id: 'go-text-bad8' }));
  add('get_paste image', call(123, 'get_paste', { id: 'go-img-1' }));
  add('get_paste expiring', call(124, 'get_paste', { id: 'go-text-exp' }));
  add('get_paste private owner', call(125, 'get_paste', { id: 'go-text-priv' }));
  add('get_paste private anonymous', call(126, 'get_paste', { id: 'go-text-priv' }), { auth: false });
  add('get_paste anon private anonymous', call(127, 'get_paste', { id: 'go-text-anonpriv' }), { auth: false });
  add('get_paste notif', call(128, 'get_paste', { id: 'go-text-notif' }));
  add('get_paste missing', call(129, 'get_paste', { id: 'nope-nope' }));
  add('get_paste no id', call(130, 'get_paste', {}));
  add('get_paste id number', call(131, 'get_paste', { id: 7 }));
  add('get_paste no args', call(132, 'get_paste'));
  add('get_paste big text', call(133, 'get_paste', { id: 'go-text-near' }));
  add('get_paste empty image', call(134, 'get_paste', { id: 'go-img-empty' }));

  // --- list_pastes (order is compared as a set: created_at ties)
  add('list_pastes limit string', call(140, 'list_pastes', { limit: '10' }));
  add('list_pastes limit float', call(141, 'list_pastes', { limit: 1.5 }));
  add('list_pastes limit exp', call(142, 'list_pastes', { limit: 1e2 }).replace('100', '1e2'));
  add('list_pastes limit huge', call(143, 'list_pastes', {}).replace('{}', '{"limit":99999999999999999999}'));
  add('list_pastes limit bool', call(144, 'list_pastes', { limit: true }));
  add('list_pastes args string', call(145, 'list_pastes', 'x'));
  // Default limit 20 < row count: which 20 depends on created_at ties, so
  // only the shape is compared ('shape'); full listings compare as sets.
  add('list_pastes args null', call(146, 'list_pastes', null), { compare: 'shape' });
  add('list_pastes anonymous empty owner', call(147, 'list_pastes', { limit: 1000 }), { auth: false, compare: 'set' });
  add('list_pastes authed', call(148, 'list_pastes', {}), { compare: 'shape' });
  add('list_pastes no args', call(149, 'list_pastes'), { compare: 'shape' });
  add('list_pastes negative', call(150, 'list_pastes', { limit: -3 }), { compare: 'shape' });
  add('list_pastes limit 100', call(151, 'list_pastes', { limit: 100 }), { compare: 'set' });
  add('list_pastes limit 1', call(152, 'list_pastes', { limit: 1 }), { compare: 'shape' });

  // --- attachments
  add('add_attachment', call(160, 'add_attachment', { paste_id: 'go-text-1', name: 'shot-1.png', content: PNG.toString('base64') }));
  add('add_attachment sniff', call(161, 'add_attachment', { paste_id: 'go-text-1', name: 'notes', content: Buffer.from('hello notes').toString('base64') }));
  add('add_attachment override ct', call(162, 'add_attachment', { paste_id: 'go-text-1', name: 'data.bin', content: 'QQ==', content_type: 'application/x-thing' }));
  add('add_attachment replace', call(163, 'add_attachment', { paste_id: 'go-text-1', name: 'notes', content: Buffer.from('hello again').toString('base64') }));
  add('add_attachment no paste_id', call(164, 'add_attachment', { name: 'a', content: 'QQ==' }));
  add('add_attachment no name', call(165, 'add_attachment', { paste_id: 'go-text-1', content: 'QQ==' }));
  add('add_attachment bad name', call(166, 'add_attachment', { paste_id: 'go-text-1', name: 'Bad Name', content: 'QQ==' }));
  add('add_attachment dotdot', call(167, 'add_attachment', { paste_id: 'go-text-1', name: 'a..b', content: 'QQ==' }));
  add('add_attachment no content', call(168, 'add_attachment', { paste_id: 'go-text-1', name: 'a' }));
  add('add_attachment bad base64', call(169, 'add_attachment', { paste_id: 'nope-nope', name: 'a', content: '@@' }));
  add('add_attachment missing paste', call(170, 'add_attachment', { paste_id: 'nope-nope', name: 'a', content: 'QQ==' }));
  add('add_attachment anonymous', call(171, 'add_attachment', { paste_id: 'go-text-1', name: 'a', content: 'QQ==' }), { auth: false });
  add('add_attachment ownerless paste', call(172, 'add_attachment', { paste_id: 'go-text-anon', name: 'a', content: 'QQ==' }));
  add('add_attachment type error', call(173, 'add_attachment', { paste_id: 1 }));
  add('list_attachments', call(174, 'list_attachments', { paste_id: 'go-text-1' }));
  add('list_attachments empty', call(175, 'list_attachments', { paste_id: 'go-img-1' }));
  add('list_attachments private anonymous', call(176, 'list_attachments', { paste_id: 'go-text-priv' }), { auth: false });
  add('list_attachments missing', call(177, 'list_attachments', { paste_id: 'nope-nope' }));
  add('list_attachments no id', call(178, 'list_attachments', {}));
  add('delete_attachment', call(179, 'delete_attachment', { paste_id: 'go-text-1', name: 'data.bin' }));
  add('delete_attachment again', call(180, 'delete_attachment', { paste_id: 'go-text-1', name: 'data.bin' }));
  add('delete_attachment invalid name', call(181, 'delete_attachment', { paste_id: 'go-text-1', name: 'BAD' }));
  add('delete_attachment missing args', call(182, 'delete_attachment', { paste_id: 'go-text-1' }));
  add('delete_attachment missing paste', call(183, 'delete_attachment', { paste_id: 'nope-nope', name: 'a' }));
  add('delete_attachment anonymous', call(184, 'delete_attachment', { paste_id: 'go-text-1', name: 'notes' }), { auth: false });
  add('list_attachments after', call(185, 'list_attachments', { paste_id: 'go-text-1' }));

  // --- delete_paste
  add('delete_paste ownerless by authed', call(190, 'delete_paste', { id: 'go-text-anon' }));
  add('delete_paste others by anonymous', call(191, 'delete_paste', { id: 'go-img-2' }), { auth: false });
  add('delete_paste', call(192, 'delete_paste', { id: 'go-img-2' }));
  add('delete_paste again', call(193, 'delete_paste', { id: 'go-img-2' }));
  add('delete_paste no id', call(194, 'delete_paste', {}));
  add('delete_paste no args', call(195, 'delete_paste'));
  add('delete_paste with attachments', call(196, 'delete_paste', { id: 'go-text-1' }));
  add('get_paste deleted', call(197, 'get_paste', { id: 'go-text-1' }));

  // --- other methods on /mcp
  add('GET /mcp', undefined, { method: 'GET' });
  add('DELETE /mcp', undefined, { method: 'DELETE' });
  add('PUT /mcp', undefined, { method: 'PUT' });
  add('OPTIONS /mcp', undefined, { method: 'OPTIONS' });
  return c;
}
