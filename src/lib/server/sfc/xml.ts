/** The little XML that SFC's SOAP service needs. No import: scripts use it too. */

export type XmlValue = string | number | XmlObject | XmlObject[];
export interface XmlObject {
	[name: string]: XmlValue | undefined;
}

export function escapeXml(text: string): string {
	return (
		text
			// Not allowed in XML 1.0, even escaped
			// eslint-disable-next-line no-control-regex
			.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, ' ')
			.replace(/&/g, '&amp;')
			.replace(/</g, '&lt;')
			.replace(/>/g, '&gt;')
			.replace(/"/g, '&quot;')
	);
}

/** Children in the order given, arrays as repeated elements, undefined left out */
export function toXml(object: XmlObject): string {
	return Object.entries(object)
		.flatMap(([name, value]) =>
			value === undefined
				? []
				: Array.isArray(value)
				? value.map((v) => [name, v])
				: [[name, value]]
		)
		.map(([name, value]) => {
			const content = typeof value === 'object' ? toXml(value as XmlObject) : escapeXml(`${value}`);
			return `<${name}>${content}</${name}>`;
		})
		.join('');
}

export interface XmlNode {
	name: string;
	text: string;
	children: XmlNode[];
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decode(text: string): string {
	return text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (match, entity: string) => {
		if (entity[0] !== '#') {
			return ENTITIES[entity] ?? match;
		}
		const code =
			entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
		return code <= 0x10ffff ? String.fromCodePoint(code) : match;
	});
}

/** Names lose their namespace prefix. Throws on anything that is not well nested. */
export function parseXml(xml: string): XmlNode {
	const root: XmlNode = { name: '', text: '', children: [] };
	const stack = [root];
	const token =
		/<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<(\/?)([\w:.-]+)((?:\s+[^<>]*?)?)(\/?)>|([^<]+)/g;
	let end = 0;
	for (const match of xml.trim().matchAll(token)) {
		if (match.index !== end) {
			break;
		}
		end += match[0].length;
		const [, cdata, closing, qualifiedName, , selfClosing, text] = match;
		const current = stack[stack.length - 1];
		if (cdata !== undefined) {
			current.text += cdata;
		} else if (text !== undefined) {
			current.text += decode(text);
		} else if (qualifiedName) {
			const name = qualifiedName.replace(/^.*:/, '');
			if (closing) {
				if (stack.length < 2 || current.name !== name) {
					throw new Error('malformed XML');
				}
				stack.pop();
			} else {
				const node: XmlNode = { name, text: '', children: [] };
				current.children.push(node);
				if (!selfClosing) {
					stack.push(node);
				}
			}
		}
	}
	if (end !== xml.trim().length || stack.length !== 1 || root.children.length !== 1) {
		throw new Error('malformed XML');
	}
	return root.children[0];
}

export function child(node: XmlNode | undefined, name: string): XmlNode | undefined {
	return node?.children.find((c) => c.name === name);
}

/** Trimmed text of a child, undefined when it is absent or empty */
export function childText(node: XmlNode | undefined, name: string): string | undefined {
	return child(node, name)?.text.trim() || undefined;
}
