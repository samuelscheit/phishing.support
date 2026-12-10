import { homeShareCard, SHARE_CARD_SIZE } from "@/lib/seo/share_card";

export const alt = "Phishing Support: Forward phishing. We take it down.";
export const size = SHARE_CARD_SIZE;
export const contentType = "image/png";

export default function Image() {
	return homeShareCard();
}
