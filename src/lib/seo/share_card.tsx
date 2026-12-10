import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ImageResponse } from "next/og";

/** Share cards are 1200×630, the size every network crops to. */
export const SHARE_CARD_SIZE = { width: 1200, height: 630 };

const TONES = {
	danger: { badge: "#dc2626", text: "#ffffff" },
	safe: { badge: "#059669", text: "#ffffff" },
	pending: { badge: "#2563eb", text: "#ffffff" },
	neutral: { badge: "#52525b", text: "#ffffff" },
} as const;

let assets: { shield: string; regular: Buffer; bold: Buffer } | undefined;

/** The site's shield icon as a data URL, and Geist in both weights the card uses (next/og bundles only the regular one); read once. */
function shareCardAssets() {
	assets ??= {
		shield: `data:image/svg+xml;base64,${readFileSync(join(process.cwd(), "src/app/icon.svg")).toString("base64")}`,
		regular: readFileSync(join(process.cwd(), "node_modules/next/dist/compiled/@vercel/og/Geist-Regular.ttf")),
		bold: readFileSync(join(process.cwd(), "src/assets/fonts/Geist-Bold.ttf")),
	};
	return assets;
}

/**
 * The homepage & social-media banner: split Swiss editorial left panel +
 * 3-route takedown slip on the right. Scales cleanly to any 1200:630 size
 * (1200×630 for OG/Twitter, 3840×2016 for 4K).
 */
export function homeShareCard(size: { width: number; height: number } = SHARE_CARD_SIZE): ImageResponse {
	const scale = size.width / SHARE_CARD_SIZE.width;
	const px = (n: number) => Math.round(n * scale);
	const { shield, regular, bold } = shareCardAssets();
	const routes = ["Cloudflare", "Registrar", "Netcraft"];

	return new ImageResponse(
		(
			<div style={{ width: "100%", height: "100%", display: "flex", background: "#ffffff", color: "#09090b", fontFamily: "Geist" }}>
				<div
					style={{
						width: px(690),
						height: "100%",
						padding: `${px(58)}px ${px(48)}px ${px(54)}px ${px(64)}px`,
						display: "flex",
						flexDirection: "column",
						justifyContent: "space-between",
						borderRight: `${px(2)}px solid #e4e4e7`,
						background: "#ffffff",
					}}
				>
					<div style={{ display: "flex", alignItems: "center", gap: px(18) }}>
						{/* eslint-disable-next-line @next/next/no-img-element -- rendered by Satori, not the browser */}
						<img src={shield} width={px(52)} height={px(52)} alt="" />
						<div style={{ fontSize: px(34), fontWeight: 700, letterSpacing: px(-0.8), color: "#09090b" }}>Phishing Support</div>
					</div>
					<div style={{ display: "flex", flexDirection: "column", fontSize: px(64), fontWeight: 700, lineHeight: 1.06, letterSpacing: px(-2.4), color: "#09090b" }}>
						<span style={{ whiteSpace: "nowrap" }}>Forward phishing.</span>
						<span style={{ whiteSpace: "nowrap" }}>We take it down.</span>
					</div>
					<div style={{ fontSize: px(28), fontWeight: 700, color: "#4174f2", letterSpacing: px(-0.3) }}>phishing.support</div>
				</div>
				<div style={{ width: px(510), height: "100%", background: "#f4f5f7", padding: `${px(56)}px ${px(46)}px`, display: "flex", alignItems: "center", justifyContent: "center" }}>
					<div style={{ width: "100%", background: "#ffffff", border: `${px(2)}px solid #e4e4e7`, borderRadius: px(16), overflow: "hidden", display: "flex", flexDirection: "column" }}>
						<div style={{ padding: `${px(26)}px ${px(30)}px`, borderBottom: `${px(2)}px solid #f0f0f2`, display: "flex", alignItems: "center", background: "#fafafa" }}>
							<div
								style={{
									display: "flex",
									alignItems: "center",
									gap: px(10),
									background: "#fef2f2",
									color: "#b91c1c",
									border: `${px(2)}px solid #fecaca`,
									fontSize: px(24),
									fontWeight: 700,
									padding: `${px(8)}px ${px(20)}px`,
									borderRadius: 9999,
								}}
							>
								<div style={{ width: px(11), height: px(11), borderRadius: 9999, background: "#dc2626" }} />
								<span>Phishing</span>
							</div>
						</div>
						<div style={{ padding: `${px(10)}px ${px(30)}px`, display: "flex", flexDirection: "column" }}>
							{routes.map((name, i) => (
								<div
									key={name}
									style={{
										display: "flex",
										alignItems: "center",
										justifyContent: "space-between",
										padding: `${px(22)}px 0`,
										borderBottom: i < routes.length - 1 ? `${px(2)}px solid #f4f4f5` : "none",
										fontSize: px(28),
										fontWeight: 700,
										color: "#18181b",
									}}
								>
									<span>{name}</span>
									<svg width={px(28)} height={px(28)} viewBox="0 0 24 24" fill="none">
										<path d="M5 13l4 4L19 7" stroke="#059669" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" />
									</svg>
								</div>
							))}
						</div>
						<div
							style={{
								padding: `${px(24)}px ${px(30)}px`,
								borderTop: `${px(2)}px solid #d1fae5`,
								background: "#ecfdf5",
								display: "flex",
								alignItems: "center",
								gap: px(12),
								fontSize: px(27),
								fontWeight: 700,
								color: "#065f46",
							}}
						>
							<div style={{ width: px(13), height: px(13), borderRadius: 9999, background: "#10b981" }} />
							<span>Taken down</span>
						</div>
					</div>
				</div>
			</div>
		),
		{
			...size,
			fonts: [
				{ name: "Geist", data: regular, weight: 400, style: "normal" },
				{ name: "Geist", data: bold, weight: 700, style: "normal" },
			],
		},
	);
}

/**
 * A share card: the site's name, a headline, and an optional verdict badge.
 * Long headlines shrink so they never overflow the card.
 */
export function shareCard(params: { eyebrow: string; headline: string; badge?: { label: string; tone: keyof typeof TONES } }): ImageResponse {
	const { eyebrow, headline, badge } = params;
	const fontSize = headline.length > 60 ? 52 : headline.length > 32 ? 64 : 80;
	const { shield, regular, bold } = shareCardAssets();
	return new ImageResponse(
		(
			<div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", justifyContent: "space-between", padding: 72, background: "linear-gradient(135deg, #ffffff 0%, #eef2ff 100%)", fontFamily: "Geist" }}>
				<div style={{ display: "flex", alignItems: "center", gap: 20 }}>
					{/* eslint-disable-next-line @next/next/no-img-element -- the share card is rendered by Satori, not the browser */}
					<img src={shield} width={64} height={64} alt="" />
					<div style={{ fontSize: 40, fontWeight: 700, color: "#111827" }}>Phishing Support</div>
				</div>
				<div style={{ display: "flex", flexDirection: "column", gap: 28 }}>
					<div style={{ fontSize: 30, fontWeight: 400, color: "#4b5563" }}>{eyebrow}</div>
					<div style={{ fontSize, fontWeight: 700, color: "#111827", lineHeight: 1.1, letterSpacing: -1, wordBreak: "break-word" }}>{headline}</div>
				</div>
				<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
					{badge ? (
						<div style={{ display: "flex", padding: "14px 28px", borderRadius: 999, background: TONES[badge.tone].badge, color: TONES[badge.tone].text, fontSize: 34, fontWeight: 700 }}>{badge.label}</div>
					) : (
						<div style={{ display: "flex" }} />
					)}
					<div style={{ fontSize: 28, color: "#4174f2", fontWeight: 600 }}>phishing.support</div>
				</div>
			</div>
		),
		{
			...SHARE_CARD_SIZE,
			fonts: [
				{ name: "Geist", data: regular, weight: 400, style: "normal" },
				{ name: "Geist", data: bold, weight: 700, style: "normal" },
			],
		},
	);
}
