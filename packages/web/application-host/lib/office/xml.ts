import { createRequire } from 'node:module';

// xmldom's declarations import the browser DOM globally. Keep its small XML
// API local so the Node Host retains Node's streams, fetch and WebCrypto types.
export interface XmlNode {
  readonly nodeType: number;
  readonly localName: string | null;
  readonly childNodes: ArrayLike<XmlNode>;
  readonly parentNode: XmlElement | null;
  readonly nextSibling: XmlNode | null;
  textContent: string | null;
  cloneNode(deep: boolean): XmlNode;
}
export interface XmlElement extends XmlNode {
  readonly localName: string;
  readonly ownerDocument: XmlDocument;
  readonly firstChild: XmlNode | null;
  getElementsByTagName(name: string): ArrayLike<XmlElement>;
  getElementsByTagNameNS(namespace: string, name: string): ArrayLike<XmlElement>;
  getAttribute(name: string): string | null;
  getAttributeNS(namespace: string, name: string): string | null;
  hasAttribute(name: string): boolean;
  setAttribute(name: string, value: string): void;
  setAttributeNS(namespace: string, name: string, value: string): void;
  removeAttribute(name: string): void;
  appendChild(node: XmlNode): XmlNode;
  insertBefore(node: XmlNode, before: XmlNode | null): XmlNode;
  removeChild(node: XmlNode): XmlNode;
  replaceChild(node: XmlNode, previous: XmlNode): XmlNode;
}
export interface XmlDocument extends XmlNode {
  readonly documentElement: XmlElement;
  getElementsByTagName(name: string): ArrayLike<XmlElement>;
  getElementsByTagNameNS(namespace: string, name: string): ArrayLike<XmlElement>;
  createElementNS(namespace: string, name: string): XmlElement;
}
type XmlCodec = {
  DOMParser: new(options?: { onError(level: 'warning' | 'error' | 'fatalError', message: string): void }) => { parseFromString(source: string, mime: string): XmlDocument };
  XMLSerializer: new() => { serializeToString(node: XmlNode): string };
};
const require = createRequire(import.meta.url);
let codec: XmlCodec | undefined;
const xml = () => codec ??= require('@xmldom/xmldom') as XmlCodec;
export function parseOfficeXml(source: string, options?: ConstructorParameters<XmlCodec['DOMParser']>[0]): XmlDocument {
  return new (xml().DOMParser)(options).parseFromString(source, 'application/xml');
}
export function serializeOfficeXml(node: XmlNode): string {
  return new (xml().XMLSerializer)().serializeToString(node);
}
