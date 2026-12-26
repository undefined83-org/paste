// Go-compatible JSON scanner, struct decoder and marshaler for MCP.
export {
  SyntaxError,
  checkValid,
  goQuote,
  skipSpace,
  skipValue,
} from './gojson-scanner';
export {
  unmarshalStruct,
  unmarshalStructArray,
  unquote,
  type Decoded,
  type FieldKind,
  type StructSpec,
} from './gojson-unmarshal';
export {
  GoBytes,
  RawJSON,
  encodeString,
  goMarshal,
} from './gojson-marshal';
