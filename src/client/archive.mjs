import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const Root = fileURLToPath(new URL('../../', import.meta.url));
export const ClientDir = process.env.CLIENT_DIR ?? join(Root, 'client');
export const AssetHosts = new Set([
	'lf16-tiktok-web.tiktokcdn-us.com',
	'lf16-cdn-tos.tiktokcdn-us.com',
	'sf16-website-login.neutral.ttwstatic.com',
	'lf16-tiktok-common.tiktokcdn-us.com',
]);
export const LoginManifestPath = '/module_meta/common-login/vmok-manifest.json';
export const LoginManifestUrl = `https://www.tiktok.com${LoginManifestPath}`;

export function AssetUrl(Value) {
	const Url = new URL(Value.startsWith('//') ? `https:${Value}` : Value);
	const LoginManifest = Url.hostname === 'www.tiktok.com' && Url.pathname === LoginManifestPath && !Url.search;
	const StaticScript = Url.hostname === 'www.tiktok.com' && /^\/web-static-js\/[\w./-]+\.m?js$/.test(Url.pathname) && !Url.pathname.includes('..') && !Url.search;
	if (Url.protocol !== 'https:' || (!AssetHosts.has(Url.hostname) && !LoginManifest && !StaticScript) || Url.port || Url.username || Url.password) {
		throw new Error('UnapprovedAssetOrigin');
	}
	if (!LoginManifest && !StaticScript && !Url.pathname.startsWith('/obj/')) throw new Error('UnapprovedAssetPath');
	return Url;
}

export function LocalAsset(Value) {
	const Url = AssetUrl(Value);
	return `/_client/${Url.host}${Url.pathname}${Url.search}`;
}

const Pending = new Map();
export async function MessageUploader(Original) {
	const Match = Original.toString('utf8', 0, 300).match(/^\(self\.(\w+)=self\.\1\|\|\[\]\)\.push\(\[\[([^\]]*)\],\{(\d+):/);
	if (!Match) return Original;
	const Shim = await readFile(join(Root, 'src/client/uploader.js'), 'utf8');
	return Buffer.from(`(self.${Match[1]}=self.${Match[1]}||[]).push([[${Match[2]}],{${Match[3]}:function(e){e.exports=${Shim.trim()}}}]);`);
}

const BrowserHeaders = { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36' };
export const AssetFile = Value => join(ClientDir, 'assets', createHash('sha256').update(AssetUrl(Value).href).digest('hex'));

export async function Asset(Value) {
	const Url = AssetUrl(Value);
	const Path = AssetFile(Value);
	try { return await readFile(Path); } catch (Error) { if (Error.code !== 'ENOENT') throw Error; }
	if (Pending.has(Path)) return Pending.get(Path);
	const Work = (async () => {
		const Response = await fetch(Url, { redirect: 'error', signal: AbortSignal.timeout(30000) });
		if (!Response.ok) throw new Error(`AssetHTTP${Response.status}`);
		if (Number(Response.headers.get('content-length')) > 32 * 1024 * 1024) throw new Error('AssetTooLarge');
		const Body = Buffer.from(await Response.arrayBuffer());
		if (Body.length > 32 * 1024 * 1024) throw new Error('AssetTooLarge');
		await mkdir(join(ClientDir, 'assets'), { recursive: true });
		await writeFile(Path, Body);
		return Body;
	})();
	Pending.set(Path, Work);
	try { return await Work; } finally { Pending.delete(Path); }
}

export function RewriteAssets(Text, Origin) {
	// Ad blockers' cookie lists block "/cookie-banner" off tiktok.com, which crashes the login page. server.mjs maps the name back.
	Text = Text.replace(/(\d+):"cookie-banner"/g, '$1:"kk-cn"');
	for (const Host of AssetHosts) {
		Text = Text.replaceAll(`https://${Host}`, `/_client/${Host}`)
			.replaceAll(`//${Host}`, `/_client/${Host}`);
	}
	Text = Text.replaceAll(LoginManifestUrl, `/_client/www.tiktok.com${LoginManifestPath}`);
	Text = Text.replace(/\(!!(\w)\.isStrangerConversation\|\|!!\(null==\((\w)=\1\.instance\)\?void 0:\2\.lastMessage\)\)/g, '!0');
	Text = Text.replace(/(dm_riskyGroupChat_groupClosed_body[^)]*\)\}\):\(0,\w+\.Y\)\(\w+,\{isFlexibleUI:\w+,hasUnread:\w+>0,children:)(\w)\}/g, '$1$2||"No messages yet"}');
	return Origin ? Text.replaceAll('https://www.tiktok.com', Origin).replaceAll('//www.tiktok.com', Origin) : Text;
}

export function ReadJsonScript(Html, Id) {
	const Match = Html.match(new RegExp(`<script[^>]*id="${Id}"[^>]*>([\\s\\S]*?)<\\/script>`));
	if (!Match) throw new Error(`MissingScript:${Id}`);
	const Text = Match[1].trim();
	return JSON.parse(Text.startsWith('{&quot;') ? Text.replace(/&(quot|amp|lt|gt|#39);/g, (_, Name) => ({ quot: '"', amp: '&', lt: '<', gt: '>', '#39': "'" })[Name]) : Text);
}

export function ReplaceJsonScript(Html, Id, Value) {
	return Html.replace(new RegExp(`(<script[^>]*id="${Id}"[^>]*>)[\\s\\S]*?(<\\/script>)`),
		(_, Open, Close) => Open + JSON.stringify(Value).replaceAll('<', '\\u003c') + Close);
}

const Captures = new Map();
async function CapturePage(Source, Name, Label, Scripts, Refresh) {
	if (!Refresh) {
		try { return await readFile(join(ClientDir, `${Name}.html`), 'utf8'); }
		catch (Error) { if (Error.code !== 'ENOENT') throw Error; }
	}
	if (Captures.has(Name)) return Captures.get(Name);
	const Job = (async () => {
		const Response = await fetch(Source, {
			headers: BrowserHeaders,
			signal: AbortSignal.timeout(30000),
		});
		if (!Response.ok) throw new Error(`${Label}PageHTTP${Response.status}`);
		const Html = await Response.text();
		for (const Id of Scripts) ReadJsonScript(Html, Id);
		const Entries = new Set();
		for (const Match of Html.matchAll(/<(?:script|link)\b[^>]*(?:src|href)="((?:https:)?\/\/[^"<>]+)"/g)) {
			const Url = new URL(Match[1].startsWith('//') ? `https:${Match[1]}` : Match[1]);
			if (AssetHosts.has(Url.hostname) && /\.(?:js|css|woff2?)(?:\?|$)/.test(Url.href)) Entries.add(Url.href);
		}
		if (Entries.size < 5) throw new Error(`Incomplete${Label}Page`);
		const Queue = [...Entries];
		await Promise.all(Array.from({ length: 6 }, async () => { while (Queue.length) await Asset(Queue.pop()); }));
		await mkdir(ClientDir, { recursive: true });
		await writeFile(join(ClientDir, `${Name}.html.pending`), Html);
		await rename(join(ClientDir, `${Name}.html.pending`), join(ClientDir, `${Name}.html`));
		await writeFile(join(ClientDir, `${Name}-build.json`), JSON.stringify({ source: Source, capturedAt: new Date().toISOString(), sha256: createHash('sha256').update(Html).digest('hex'), entries: [...Entries] }, null, '\t'));
		return Html;
	})();
	Captures.set(Name, Job);
	try { return await Job; } finally { Captures.delete(Name); }
}
export const CaptureLoginPage = (Refresh = false) => CapturePage('https://www.tiktok.com/login', 'login', 'Login', ['SIGI_STATE', '__UNIVERSAL_DATA_FOR_REHYDRATION__'], Refresh);
export const CaptureStudioPage = (Refresh = false, Upload = false) => CapturePage(`https://www.tiktok.com/tiktokstudio${Upload ? '/upload' : ''}`, Upload ? 'studio-upload' : 'studio', 'Studio', ['_REGION_DATA_', '__Creator_Center_Context__'], Refresh);
export const CaptureNotFoundPage = (Refresh = false) => CapturePage('https://www.tiktok.com/404?fromUrl=/', 'notfound', 'NotFound', ['tiktok-environment'], Refresh);
const NotFoundSources = {
	'importmap.json': 'https://www.tiktok.com/node-webapp/api/importmap',
	'common-app-context.json': 'https://www.tiktok.com/node-webapp/api/common-app-context?lang=en',
	'biz-context.json': 'https://www.tiktok.com/node-webapp/api/biz-context?lang=en',
	'text-webapp.json': 'https://starling.tiktokv.us/check_and_get_text/5dc26cf008d511e9b571e1bc0c9e23b5/normal/Webapp?lang=en',
};
export async function CaptureNotFoundData() {
	await mkdir(join(ClientDir, 'notfound'), { recursive: true });
	for (const [Name, Source] of Object.entries(NotFoundSources)) {
		const Response = await fetch(Source, { headers: BrowserHeaders, signal: AbortSignal.timeout(30000) });
		if (!Response.ok) throw new Error(`NotFoundDataHTTP${Response.status}`);
		const Value = await Response.json();
		if (Name === 'common-app-context.json') Object.assign(Value, { wid: '1000000000000000000', odinId: '1000000000000000000', encryptedWebid: '', csrfToken: '', nonce: '', requestId: 'local', webIdCreatedTime: '0', userAgent: '' });
		await writeFile(join(ClientDir, 'notfound', Name), JSON.stringify(Value));
	}
}
export const NotFoundData = Name => readFile(join(ClientDir, 'notfound', Name), 'utf8');
