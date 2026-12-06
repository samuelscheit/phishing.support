# Investigation routes: every way to get a real case opened

Date: 2026-12-06. Scope: how phishing.support (operator Samuel Scheit, private individual, Bavaria; sender support@phishing.support) gets real criminal investigations (a case number, prosecutor or police action) started against the operators of the 578 phishing sites it has reported. Research only: no code, no mail sent.

Builds on, does not repeat: [infrastructure-country-intake.md](infrastructure-country-intake.md), [criminal-referral-routes.md](criminal-referral-routes.md), [cross-border-investigation-instruments.md](cross-border-investigation-instruments.md), [multi-country-coordination.md](multi-country-coordination.md), `src/lib/referral/countries.ts`. Facts marked **[unverified]** need a primary-source check or a test submission before the app relies on them.

---

## 0. Bottom line

1. **The lever is a German Tatort, not a foreign intake.** Foreign authorities almost never open cases on a foreign non-victim's report (earlier docs). German prosecutors must open one (§ 152(2) StPO) once a German Tatort exists. A Tatort exists wherever the result of the offence occurred or *was meant to occur* (§ 9(1) StGB). Every phishing mail that reached a person in Germany is such a place: the forged-data offence (§ 269 StGB, "Gebrauchen") is completed where the recipient perceives the forged mail, and the planned fraud's intended result lies at the recipient too. **Samuel's own inbox in Bavaria is a Bavarian Tatort** for every campaign that mailed him, which is exactly the "Bavarian link" the Zentralstelle Cybercrime Bayern (ZCB) said it lacks. Every phishing.support user in Germany who forwards a mail is another Tatort, at their residence.
2. **A server in Germany alone does not create a Tatort.** The BGH (3 StR 88/14) and OLG München (2 Ws 1136/20) treat the server as a mere tool, not a place of action; part of the literature disagrees. In practice a German server is still worth a lot: German prosecutors can seize and search it at once (§§ 94, 98, 162 StPO) and get the customer data under § 100j StPO, without any treaty. A Contabo server in Munich or Nuremberg combined with a Bavarian recipient makes a strong ZCB case.
3. **Then the German case pulls in the foreign layers.** Once a German case exists, the prosecutor gets the data through e-Evidence (EPOC) in the EU, the 24/7 network and treaties elsewhere, Europol/Eurojust, and voluntary disclosure by US providers (18 U.S.C. § 2702(c)(6)). That is the realistic route for the US, NL, PL, MD, GB and Cloudflare origins.
4. **Abroad, three direct routes come with a legal duty to decide and tell the reporter:** Poland (written zawiadomienie; the reporter must be told within 6 weeks whether a case was opened or refused, art. 305 § 4 and 306 § 3 kpk, with a complaint for inaction), Lithuania (known), and **Russia** (a signed заявление must be registered in the KUSP log; the reporter must be told the decision and can appeal it to a court, Art. 144/145/125 UPK). Turkey's ihbar is similar (known). These are the cases where a filing from Germany legally *forces* a decision.
5. **Brand owners are victims; phishing.support is not.** Only a victim (Verletzter) can force a prosecution in Germany (Klageerzwingung, § 172 StPO) or file the Strafantrag that some offences need (§ 202a via § 205, § 143 MarkenG in non-commercial cases). Partnering with impersonated brands, which already run fraud units that file criminal complaints, is the highest-leverage partnership.

---

## 1. What makes an authority open a case

| Factor | Effect | How phishing.support supplies it |
|---|---|---|
| Jurisdiction under that state's own law | Without it the case is dropped or transferred | German recipients (§ 9 StGB); brand seat; server location as investigative anchor |
| Legality principle (DE, PL, LT, TR, RU, MD, AT) vs. opportunity principle (US, GB, NL, FR, SG, HK) | Legality: must register and decide; opportunity: may ignore | Prefer legality-principle intakes for direct filings |
| Named, reachable complainant | Anonymous tips usually create no case (RU Art. 141(7) UPK, PL, DE practice) | Samuel signs, named, with postal address |
| Victim/injured party | Needed for Klageerzwingung, Strafantrag, most portals (IC3, eCrime UAE, HK e-Report) | Users who received mails (witness/victim of attempt), brand owners |
| Bundling into one operator case | Prosecutors close single URLs under § 170(2) StPO; bundles of 20+ sites with shared kit/Telegram/IBAN get assigned to a Schwerpunkt unit | `mergeInfrastructure()` clusters already exist; extend clustering by kit fingerprint, exfil channel, registrant |
| Evidence that survives | Screenshots alone are weak; preserved HTML, headers, DNS/WHOIS history, hashes, timestamps | App already captures; add qualified timestamps (see criminal-referral-routes.md) |

**Never:** use harvested victim credentials from phishing kits, log into the kits' admin panels or Telegram bots, impersonate an authority or a victim, or claim to be a victim. Name the perpetrators "unknown" (Unbekannt); list hosters and Cloudflare only as data holders and witnesses, never as suspects (§ 164 StGB false suspicion risk).

---

## 2. Germany first

### 2.1 Jurisdiction (§ 9 StGB, § 7 StPO)

- **Recipient as Tatort (strongest).** A phishing mail impersonating a bank is forged evidential data; sending it so the recipient perceives it is "Gebrauchen" under § 269 StGB, attempt punishable (§ 269(2)). Several authors treat sending the mail or creating the site as already completed § 269 ([kriminalpolizei.de 2022](https://www.kriminalpolizei.de/ausgaben/2022/juni/detailansicht-juni/artikel/strafbarkeit-des-identitaetsdiebstahls-durch-phishing-pharming-und-spoofing.html)). The place where it is perceived is a place of result. Computer fraud (§ 263a) itself is usually only *prepared* (§ 263a(3)) until the data are used ([same source; KG](https://blog.burhoff.de/2012/08/computerbetrug-schon-versuch/)), but § 9(1) also covers the place where the result *was intended to occur*. **Result: StA München I** for Samuel's inbox (the operator's district belongs to AG/LG München I **[unverified: check court district]**), escalated to the ZCB as a "herausgehobenes Verfahren" (organised, high IT effort; ZCB is Bavaria-wide for those, [justiz.bayern.de](https://www.justiz.bayern.de/gerichte-und-behoerden/generalstaatsanwaltschaft/bamberg/spezial_1.php)). Courts concentrate Bavarian cybercrime trials at LG Bamberg (§ 55c GZVJu).
- **Legal soundness:** sound, provided the mail truly reached the person and belongs to the reported campaign. Do not create receipts artificially (signing up to phishing lists to "receive" mails is a grey zone; seeding honeypot addresses is legitimate research, but say openly that the address is a research mailbox).
- **German brand impersonated.** Trade-mark offence (§ 143 MarkenG) and § 269 with a German apparent issuer; the brand owner is Verletzter. Gives a Tatort where the German public was targeted **[unverified: Erfolgsort doctrine for § 143 MarkenG online]**, and the brand can file a Strafantrag and later Klageerzwingung.
- **Server in Germany.** Not a Tatort under BGH 3 StR 88/14 ([strafrecht-digital.com](https://www.strafrecht-digital.com/tatortbestimmung-im-internet/)). But: (a) the server is evidence on German soil; any StA with a case can seize it; (b) a minority view counts the storage of forged data (§ 269 "Speichern") in Germany as a result in Germany. Use the server as an investigative hook, the recipient as the jurisdictional hook.
- **Contabo:** operates its own data centres in **Munich and Nuremberg** (HQ Munich, Aschauer Str. 32a) ([contabo.com](https://contabo.com/blog/contabo-launches-data-center/), [datacentermap](https://www.datacentermap.com/germany/nuremberg/contabo/)); a Düsseldorf listing is unconfirmed; Contabo also runs US/UK/SG/JP/AU locations, so geolocate each IP **[unverified per IP]**. A Contabo DE server = data and machine in Bavaria = immediate seizure by ZCB/StA Nürnberg-Fürth or München I.
- **§ 7 StGB (offence abroad against a German)** + **§ 13a StPO**: when German law applies but no German court has venue, the BGH designates the court on the prosecution's application ([BGH 2 ARs 4/16](https://www.hrr-strafrecht.de/hrr/2/16/2-ars-4-16.php)). It needs an identified or identifiable German victim harmed in their own rights ([BGH 2 ARs 163/18](https://www.anwalt24.de/urteile/bgh/2018-06-06/2-ars-163_18)). Only a prosecutor can apply, not phishing.support. Practically irrelevant once a German recipient gives § 7 StPO venue; useful argument for ZIT when the only German link is "a German was targeted abroad".
- **ZIT Frankfurt** is the BKA's first contact when the German venue is still unclear or for mass cases across Germany ([BKA](https://www.bka.de/DE/Presse/Listenseite_Pressemitteilungen/2019/Presse2019/191216_PMFalschgeldDarknet.html)); it does not take single complaints ([finanz-forensik](https://finanz-forensik.de/glossar/zit-frankfurt/)). **Fit:** ZIT for nationwide operator clusters (one PhaaS kit, victims in many Länder); ZCB for clusters with Bavarian recipients or Bavarian servers. Offer ZIT the data feed, not single reports.
- **Other Schwerpunkt units** (all take cases with a Tatort in their Land): ZAC NRW (StA Köln), Cybercrime-Zentralstellen in Baden-Württemberg (StA Stuttgart/Mannheim), Niedersachsen (StA Verden/Osnabrück), Sachsen (GenStA Dresden ZCS), Berlin, Hamburg **[unverified: current names]**. Route each cluster by where its German recipients live, so every Land with recipients gets one bundled case.

### 2.2 Intake and form (Germany)

- Strafanzeige by plain e-mail or letter is valid (§ 158 StPO); named complainant gets an Aktenzeichen. Send to the StA directly (not the Onlinewache) so it lands with a prosecutor; ZCB address: Generalstaatsanwaltschaft Bamberg, Zentralstelle Cybercrime Bayern, Wilhelmsplatz 1, 96047 Bamberg **[unverified address]**; e-mail address for Anzeigen **[unverified; ask in first contact]**.
- Signature: none needed for § 158; e-mail with full name and address suffices. For letters use Pingen/LetterXpress (§ 6).
- Ask explicitly for (a) the Aktenzeichen, (b) notice of the decision (§ 171 StPO entitles the complainant to it), (c) a named contact for supplements, so later sites go into the same file.

### 2.3 After a refusal

- **Klageerzwingung (§ 172 StPO): not open to phishing.support**, only to the Verletzter ([OLG Celle 1 Ws 67/16](https://www.burhoff.de/asp_weitere_beschluesse/inhalte/3648.htm)). A complaint against § 170(2) closure becomes a Dienstaufsichtsbeschwerde ([BVerfG 2 BvR 723/20](https://www.bundesverfassungsgericht.de/SharedDocs/Entscheidungen/DE/2022/02/rk20220211_2bvr072320.html)). It *is* open to (a) a user who received the mail, arguably Verletzter of the attempted § 269/§ 263a, **[unverified: courts may deny for mere attempt without damage]**, (b) the brand owner. Needs a lawyer's signature and one-month deadline.
- **Dienstaufsichtsbeschwerde / Beschwerde to the GenStA:** free, automatable (letter), no deadline; forces a written review.
- **Weisungsrecht:** Landesjustizministerien can instruct their prosecutors (§§ 146, 147 GVG). A Landtag petition about a specific closure is legitimate pressure (see § 5).

### 2.4 BKA

- BKA department Cybercrime (CC) runs the 24/7 point (Budapest Art. 35), Europol/Interpol channels and ~60+ liaison officers abroad **[unverified count; Moscow post status since 2022 unknown]**. BKA does not take citizen complaints for local phishing (Länder are competent, BT-Drs. 21/2145). Use BKA as a **data partner**: offer a structured feed (STIX/CSV per cluster) to BKA CC and to ZIT, referencing the German cases already opened.
- **GC4C – German Center for CyberSecurity e.V.** (2025 successor building on G4C, the banks–BKA partnership in Wiesbaden): membership open to any natural or legal person, admitted by board decision ([gc4c-ev.de](https://gc4c-ev.de/)). The closest German counterpart to NCFTA/JC3; joining puts phishing.support in a room with bank fraud units and BKA staff. **[unverified: fees, whether BKA still sits in GC4C]**.

---

## 3. Per country (sites in the data)

Legend: Auto = automatable (M mail, L letter API, F browser form, X not). "Through DE case" = route runs via the German prosecutor (EPOC, 24/7, treaty), not filed by phishing.support.

| Country (sites) | Best route to a real case | Exact intake | Language / signature | Auto | What makes them act |
|---|---|---|---|---|---|
| **DE** (~10 direct, + all German recipients) | Strafanzeige per cluster, Tatort = recipients; ZCB for Bavaria, ZIT for nationwide | StA by mail/letter (§ 158) | German, name+address | M, L | Legality principle; bundles; German server seizable |
| **US** (Render 20, GCP ~30, AWS 9, Vercel 4, GitHub, MS, GoDaddy, Shopify, Weebly, Hostinger US; Cloudflare 324 front) | Through DE case: § 2702(c)(6) voluntary disclosure / 2703(f) via 24/7 CCIPS, MLAT. In parallel: IC3 (non-victim "on behalf" allowed), brand partners' civil seizures (Microsoft DCU model) | ic3.gov (form, no attachments, no status); tips.fbi.gov redirects cyber to IC3 and blocks multiple tips/day ([tips.fbi.gov](https://tips.fbi.gov/home)) | English; 18 U.S.C. § 1001 attestation | F (captcha) | Aggregated IC3 data feed FBI cases; losses; US victims; NCFTA |
| **HK** (LIHGL-HK 17, CPCFARM 4, NETSEC-HK 2) | HK Police e-Report Centre "Report Technology Crime and Deception" (needs account; accepts links + 30 attachments) and Scameter; DE MLA suspended since 2020 | police.gov.hk e-Report Centre; HKCERT for takedown | English/Chinese | F (account) | Only HK victims or HK-based operators; **[unverified: non-resident eligibility]** |
| **AE** (Qrator 12, Cloudzy 1) | Qrator is a proxy: first get the origin from Qrator (abuse request like Cloudflare); then route by origin country. eCrime.ae/MoI needs UAE Pass | ecrime.ae; MoI app | English/Arabic | X (UAE Pass) | UAE victims only; treat AE as a CDN, not a jurisdiction |
| **MD** (AlexHost 4 behind CF) | Through DE case (MD is Budapest party; ETS 030 party) + direct petition | National Cybercrime Reporting Platform cybercrime.mai.gov.md (launched Nov 2026); police petition form politia.md/ro/form/depune-petitie needs MSign e-signature; else signed letter ([source](https://gliadrochiana.info/cum-poti-depune-o-petitie-online-la-politia-republicii-moldova/)) | Romanian (Russian accepted in practice **[unverified]**), signed | L (letter), F (platform **[unverified foreign access]**) | Legality principle in CPP RM; AlexHost is a known bullet-proof-ish hoster: interest in a pattern case |
| **PL** (Sollutium 4 behind CF) | **Direct zawiadomienie to the prosecutor**: reporter must be told of opening/refusal (art. 305 § 4 kpk); no answer in 6 weeks → complaint to the superior prosecutor (art. 306 § 3) ([dlajurysty](https://dlajurysty.pl/prawo/art/305kpk)). Plus through DE case (EPOC) | Prokuratura Okręgowa at Sollutium's seat **[unverified seat]**, or CBZC by letter; gov.pl allows e-mail/fax/post ([gov.pl](https://www.gov.pl/web/gov/zglos-przestepstwo)); ePUAP needs Polish trusted profile | Polish; handwritten signature or QES (eIDAS Art. 25(2)) | L, M (with QES) | Legality principle (art. 10 kpk); statutory notice + complaint |
| **GB** (Cryphora 5, PowerRDP, WHG behind CF) | Through DE case (NCA 24/7, TCA MLA). Direct: Report Fraud (victims) and NCSC report@phishing.gov.uk (intel/takedown) | report@phishing.gov.uk | English | M | NCA acts on UK companies; Cryphora/WHG are UK-registered shells: Companies House + NCA intel |
| **NL** (Rack400 4) | Through DE case (EPOC; Rack400-type hosters seized before, see earlier docs) | none for foreigners | Dutch | X | Europol/BKA request |
| **CR** (4) | OIJ Sección de Delitos Informáticos: e-mail invest_informaticas@poder-judicial.go.cr (old leaflet), denuncias oij_denuncias@poder-judicial.go.cr; online denuncia needs CR digital signature ([OIJ](https://sitiooij.poder-judicial.go.cr/)) | as left | Spanish | M | Budapest party (2017); public prosecution mandatory (CPP CR art. 62 **[unverified]**) |
| **JP** (3) | Prefectural police cyber desk form (npa.go.jp/bureau/cyber/soudan.html) **[unverified foreign use]**; Council of Anti-Phishing Japan (info@antiphishing.jp) feeds police/JPCERT **[unverified]**; JC3 (police seconded, industry members) | as left | Japanese | M, F | Japanese brands/victims; JC3 partnership; EU–Japan MLA agreement for the DE case |
| **FR** (3) | Written dénonciation to procureur (J3 Paris for big cases); PHAROS tip | Letter | French, signed | L | Opportunity principle; volume/OVH clusters |
| **CN** (2) | CNCERT takedown only; no DE MLA | — | Chinese | M | Not realistic |
| **SG** (2) | I-Witness tip; formal report needs Singpass | police.gov.sg | English | F | Low |
| **MY** (2, + Evoxt behind CF) | PDRM: foreigners must report at a station (third-party claim); NSRC 997 for money already lost ([negaraku.md](https://negaraku.md/en/public-safety/how-to-report-a-scam-malaysia/)); through DE case (no DE treaty; Interpol) | — | Malay/English | X | Malaysian victims only |
| **TR** (1) | Written ihbar to the prosecutor (CMK 158; known). EGM Siber online ihbar onlineislemler.egm.gov.tr/Sayfalar/Ihbar.aspx; CİMER refuses criminal reports ([mevzuat](https://mevzuat.gov.tr/MevzuatMetin/21.5.5690.pdf)) | Letter to Cumhuriyet Başsavcılığı | Turkish, signed | L, F | Legality; decision served on reporter |
| **RU** (Qrator-fronted, Russian-linked operators) | See § 4: signed заявление to MVD UBK; KUSP registration, decision notice, court appeal; Russian brands' fraud units and FinCERT | Letter to MVD Russia, ul. Zhitnaya 16, Moscow 119049 **[unverified current address]**; мвд.рф/request_main (may need ESIA) | Russian, handwritten signature | L | Russian victims/brands; KUSP duty; Russian vendors |
| **KN** (SKN Subnet & Telecom) | KN is the shell's registration, not the server; route by the IP's real location (RIPE/ARIN geo, traceroute). KN police White Collar Crime Unit only for KN-resident operators ([police.kn](http://www.police.kn/press-releases/detail/253)) | — | English | X | Not a jurisdiction to pursue |
| **NO, RW, UA** (1 each) | Through DE case; UA: cyberpolice.gov.ua form + strong Europol ties **[unverified foreign access]** | — | — | — | — |

### Cloudflare's 285 unknown origins

The real jurisdiction of 56 % of the sites is unknown. A German prosecutor with a case can ask Cloudflare for the origin and account data (voluntary disclosure under § 2702(c)(6), or MLAT) **[unverified: Cloudflare's policy for foreign LE without MLAT]**. Before that, the app should request origin disclosure in every Cloudflare phishing report and record why 285 have no origin (no reply, not requested, Cloudflare declined). Every origin found adds a country route. Same for Qrator (12).

---

## 4. Russia: how to make it work

### 4.1 Legal mechanics (legally sound)

- **Who may file:** 59-FZ applies to foreign citizens and stateless persons unless a treaty or federal law says otherwise (Art. 1(3)) ([text](https://42.mchs.gov.ru/uploads/resource/2025-04-21/normativnye-dokumenty-reglamentiruyushchie-poryadok-rassmotreniya-obrashcheniy-grazhdan_17452291591260588486.pdf)); MVD material explicitly lists foreign citizens as possible reporters ([volchansk-adm.ru](https://volchansk-adm.ru/govinfo/govinfomvd/media/2023/3/18/o-poryadke-podachi-zayavleniya-o-prestuplenii-ob-administrativnom-pravonarushenii-o-proisshestvii/)). A crime report is a UPK matter (Art. 141): written, signed, not anonymous.
- **Duties it triggers:** registration in the KUSP log, decision within 3 days (extendable to 30) (Art. 144), the reporter is told the decision and the right to appeal (Art. 145(2)), and refusals can be appealed to the prosecutor (Art. 124) and to a court (Art. 125) **[unverified: current wording; standard UPK]**. This is a legally enforceable decision duty, stronger than in most Western intakes.
- **Jurisdiction:** Russian criminal law covers acts on Russian territory and Russian citizens abroad (UK RF Art. 11, 12). Offences: Art. 159.6 (computer fraud), 272 (unauthorised access), 273 (malware), 187 (payment instruments), 146/180 (IP/brand). Russia acts mainly when Russian victims or brands are hit; the MVD did arrest the VasyGrek group (phishing domains, foreign servers) in November 2026 after vendor reporting ([The Hacker News](https://thehackernews.com/2026/11/russian-police-arrest-3-suspected.html)).
- **Online filing:** мвд.рф "Прием обращений" exists; it may require a verified Gosuslugi (ESIA) account, and a 2026 draft order on electronic crime reports suggests e-filing of crime reports is not yet fully valid ([profile.ru](https://profile.ru/news/society/mvd-predlozhilo-razreshit-podachu-elektronnyh-zayavlenij-o-prestupleniyah-1921840/)) **[unverified]**. The Prosecutor General's internet reception requires ESIA ([epp.genproc.gov.ru](https://epp.genproc.gov.ru/ru/gprf/internet-reception/personal-receptionrequest/)). **Use signed paper letters.**

### 4.2 Routes, ranked

1. **Russian-brand sites → Russian victims' institutions.** If a site imitates Sber, T-Bank, VTB, Gosuslugi, Ozon, Wildberries, Russian Post: report to **FinCERT (Bank of Russia), fincert@cbr.ru** ([cbr.ru](https://cbr.ru/information_security/fincert/)) and to the brand's security team. FinCERT triggers extrajudicial blocking via the Prosecutor General and Roskomnadzor (since 1 Dec 2021) and shares with MVD; banks file заявления themselves. Automatable by mail. Strongest Russian route.
2. **Russian vendors who already work with MVD:** F6 (former F.A.C.C.T./Group-IB Russia), BI.ZONE (Sber), Kaspersky. They feed MVD cases for their clients. Offer them the feed for Russia-linked clusters. Mail; **[unverified: public intake addresses]**. EU sanctions: Sber and BI.ZONE-related entities may be sanctioned; sharing threat data without payment is not a transfer of funds or economic resources, but check the sanctions list before any contract **[legal check needed]**.
3. **Direct заявление to MVD UBK (Управление по организации борьбы с противоправным использованием ИКТ)** for clusters with evidence of Russian operators (Russian-language kits, Qrator front, Russian payment/Telegram traces). Signed Russian letter, KUSP number requested, appeal on refusal. Legally sound; outcome low for foreign victims, but each refusal is a documented precedent and the appeal forces a reasoned answer.
4. **Prosecutor General / regional prosecutor** complaint about MVD inaction (59-FZ, by letter) after a refusal.
5. **Roskomnadzor / Gosuslugi anti-phishing form** (pos.gosuslugi.ru/lkp/poll-anti-fishing/): blocking only, no case.

### 4.3 What "lobbying in Russia" realistically looks like

- **Public-interest framing Russia accepts:** Russian authorities publicly fight phishing against Russians; they ignore phishing against Westerners. The pitch that works: "these operators also run campaigns against Russian brands" (show it with data), or "Russian infrastructure company Qrator protects them" (reputational pressure on Qrator, which publishes research and cares about its standing at RIPE).
- **Vendor and press channels:** Russian tech press (CNews, Kommersant, Habr) covers phishing-kit takedowns; a data-driven Habr post in Russian about a Russian-linked kit, with the KUSP number and the MVD's answer, is the realistic "lobby". **[risky: reputational exposure of Samuel]**.
- **Not realistic:** German–Russian police cooperation (frozen since 2022; Interpol restricts Russia's access); Russia extraditing citizens (constitutionally barred).
- **Personal risk (Samuel accepted it):** the complainant's identity sits in the Russian case file and can reach suspects at case end; travel to Russia/Belarus/CIS later carries a small risk of being summoned as witness. Not illegal under German or EU law.

---

## 5. Supranational bodies and intermediaries

| Body | Can phishing.support use it directly? | Realistic use |
|---|---|---|
| Europol EC3 | No (Art. 26 Europol Reg.: private reports only to find the national unit) | Via BKA in a German case; AGRD/Advisory Group application (known) |
| Eurojust | No | Via the German prosecutor for a JIT with PL/MD/NL (funding up to €50k) |
| Interpol | No (CKE knowledge exchange on request) | Via BKA NCB; operations like HAECHI/First Light |
| NCFTA (US) | Membership for companies; dues **[unverified amount]**; remote membership exists ([ncfta.net](https://www.ncfta.net/become-a-partner)) | Feeds FBI; too costly now; revisit with a US brand partner |
| JC3 (Japan, not US) | Members from finance/e-commerce/security; police seconded ([jc3.or.jp](https://www.jc3.or.jp/english/)) | Ask for data-partner status for Japan-targeting clusters |
| APWG eCX | Accredited Reporter US$1,500/yr; free Researcher Data Grant for NGOs/universities ([apwg.org](https://apwg.org/cybercrime-researcher)) | Submit to eCX (LE reads it); cheapest LE-visible channel |
| Microsoft DCU / Meta legal | Brand-owner programmes | Microsoft seized 338 RaccoonO365 domains under an SDNY order and sent a criminal referral ([Microsoft](https://blogs.microsoft.com/on-the-issues/2025/09/16/microsoft-seizes-338-websites-to-disrupt-rapidly-growing-raccoono365-phishing-service/)). Send DCU clustered evidence for Microsoft-365 kits (mail: report via msrc / DCU contact **[unverified address]**) |
| GC4C (DE) | Membership open to anyone, board decision | Best German industry–LE room (§ 2.4) |
| Shadowserver, CERTs (HKCERT, aeCERT, CERT-MD, CERT Polska incydent.cert.pl, NCSC-NL) | Yes (takedown/intel) | CERT Polska and CERT-MD forward to police on request **[unverified]**; ask each CERT to pass the cluster to police with a reference to the German case |
| FinCERT (RU) | Yes, mail | § 4 |

---

## 6. Precedent-setting and lobbying (Germany/EU)

1. **First Bavarian recipient-based ZCB case.** Reply to the ZCB: "the Bavarian link is my own receipt in Bavaria, here are N campaigns that mailed me". If accepted, it is the template for every Land. Legally sound; highest value.
2. **Petition to the Bavarian Landtag** (online, petitions by any person) and **Bundestag e-petition** (epetitionen.bundestag.de): ask for a central intake for non-victim cybercrime reports with machine-readable submissions (like the BKA ZMI for hate speech, which already processes third-party reports, [hib](https://www.bundestag.de/presse/hib/kurzmeldungen-996412)). Automatable as a web form with approval.
3. **Letters to the Bavarian Justice Minister and the BMJ**, and through them to the Justizministerkonferenz: same ask, with numbers (578 sites, X German recipients, Y Bavarian, Z closures without investigation). Letter API.
4. **Press:** after the first Aktenzeichen or the first refusal, a factual story (BR, heise, netzpolitik.org) about "who investigates phishing nobody owns". Risky only reputationally.
5. **Brand partnerships:** Sparkassen (DSGV/Finanz Informatik), DHL, Deutsche Telekom, PayPal Europe (LU), Amazon EU (LU), Microsoft, Meta. Offer: free per-brand evidence packs per cluster ready for their own Strafanzeige/Strafantrag. They are Verletzte, can force prosecution, and are already heard by ZIT/ZCB.
6. **Industry–LE programmes:** GC4C, APWG eCX, Europol AGRD (EU NGO call, known), JC3, NCFTA later.
7. **Become an "anchor case" supplier:** once one German case exists, supplements under the same Aktenzeichen are cheap for the prosecutor; ask every StA to accept monthly supplements for the cluster.

---

## 7. Automation design

All routes go through one pipeline: cluster → choose routes → generate filing → user approves per item → send → track.

- **Clustering:** extend `mergeInfrastructure()` with kit fingerprint, exfiltration channel (Telegram bot ID, webhook, form endpoint), registrant/registrar patterns, and **German recipients with consent** (postcode → Land → competent StA/Zentralstelle). Store per cluster: recipients' Länder, server countries, brands.
- **Route selection:** a `routes` table per country with fields `intake`, `channel` (mail | letter | form | api), `language`, `signature` (none | handwritten | QES | eID), `needsVictim`, `decisionDuty` (bool), `appeal`. Extends `countries.ts` `directComplaint` (add PL, RU, MD, CR; fix FR).
- **Mail:** existing sender, with PDF evidence bundle; ask for Aktenzeichen.
- **Letters:** Pingen API sends worldwide (local print or DHL, 4–18 business days), registered mail only to CH, FR, BE, DE, ES, LI ([pingen](https://www.pingen.fr/en/post-api/)); LetterXpress registered only domestic ([LXP](https://www.letterxpress.de/versandwege/api)). Handwritten signature: a scanned signature image on a printed letter is accepted by most authorities as "signed" in practice **[unverified per country; legally a facsimile, not a handwritten signature]**; for RU, PL, TR, MD, where a real signature matters, either (a) QES for EU recipients (PL, LT: eIDAS Art. 25(2) gives it handwritten effect) via a remote QES API (D-Trust sign-me, Swisscom, Skribble, Namirial **[unverified API terms]**), or (b) a pre-signed batch: Samuel signs blank signature pages once a month that a print service merges (not legal for Pingen; needs a German print-and-post service handling physical inserts **[unverified]**). Postal delivery to Russia from Germany **[unverified: Deutsche Post/DHL letter service to RU, Pingen sanctions policy]**.
- **Forms (IC3, HK e-Report, MD platform, EGM ihbar, Japanese police form, Bundestag petition):** Browser Fabric task agent (`src/lib/site_visit/agent.ts`, `src/lib/browser/fabric.ts`) fills the form from the filing, stops before submit, shows a screenshot in the approval UI, and submits on approval.
- **Captchas:** legal assessment: automated solving does not breach § 202a StGB (the form is meant for the user) or, after *Van Buren*, the CFAA, but it breaches site terms, may be read as abuse on government sites, and solver services (2Captcha etc.) send page content with Samuel's personal data to third parties (GDPR, and they use human workers abroad). **Recommendation:** relay the live challenge into the approval screen so the approval click includes solving it; a real persistent browser profile passes most invisible challenges (Turnstile, reCAPTCHA v3). No third-party solvers on government forms.
- **Translation:** LLM translation to Polish, Russian, Turkish, French, Romanian, Spanish, Japanese, Chinese with a fixed legal glossary per language and the German original attached; mark "translation by the reporter". For RU/PL/TR, the statutory provisions cited in the local language.
- **Tracking:** per filing: route, sent date, delivery proof (Pingen tracking, mail Message-ID), statutory deadline (PL 6 weeks; RU 3/10/30 days; DE none), reply parsing (Aktenzeichen, КУСП №, sygnatura), and scheduled follow-ups: PL art. 306 § 3 complaint, RU art. 124 complaint, DE Dienstaufsichtsbeschwerde. Replies into the existing inbox flow.

---

## 8. Legal soundness

| Sound | Risky (decide consciously) | Never |
|---|---|---|
| Named Strafanzeige per cluster with German recipients as Tatort | Honeypot mailboxes to receive phishing (disclose them as such) | Using harvested credentials/victim data from kits |
| Brand-owner partnership; brand files Strafantrag | Press campaigns naming hosters | Logging into kit panels, Telegram bots, admin areas |
| PL/RU/TR/LT/MD direct filings with statutory decision duties | Russian filings (personal exposure; Samuel accepts) | Claiming to be a victim or authority |
| Petitions, ministry letters, GC4C/APWG membership | Facsimile signatures where a handwritten one is required | Third-party captcha solvers with personal data; mass auto-submission without approval |
| Human-in-loop captcha in approval UI | Naming providers as suspects (§ 164 StGB): avoid | Naming non-proven persons (e.g. a registrant) as perpetrator |

---

## 9. Ranked action list

Impact per effort, highest first.

| # | Route | Impact | Effort | Build |
|---|---|---|---|---|
| 1 | Reply to ZCB: Samuel's own receipt in Bavaria as the Bavarian Tatort; first cluster bundle | Very high (first real case, template) | Low (one mail) | Now, manually drafted via app |
| 2 | Recipient-consent capture in the app: German forwarders' Land/postcode, consent to be named as witness → per-Land cluster Anzeigen to Schwerpunkt-StAs | Very high (scales #1 to all Länder) | Medium | First build |
| 3 | ZIT: offer nationwide cluster feed + BKA CC data partnership (fits the ZIT mail being drafted) | High | Low | With #1 |
| 4 | Brand-owner evidence packs (Sparkasse, DHL, PayPal, Microsoft DCU, Telekom) | High (victims can force prosecution) | Medium | Second build |
| 5 | Poland zawiadomienie (Sollutium) with 6-week tracker and art. 306 § 3 complaint | Medium (statutory answer) | Low–medium (Polish, QES or letter) | Third |
| 6 | Cloudflare/Qrator origin disclosure in every report + audit of 285 unknown | High (unlocks jurisdictions) | Low | Third |
| 7 | Russia: FinCERT + Russian brand teams for Russian-brand sites; signed заявление to MVD UBK for Russia-linked clusters with KUSP tracking | Medium (RU brands) / low (others) | Medium (letters, Russian) | Fourth |
| 8 | APWG eCX accredited reporting / Researcher Data Grant; GC4C membership | Medium | Low (fees) | Fourth |
| 9 | Landtag + Bundestag petition and ministry letters for a central non-victim intake | Medium–long term | Low | After first case outcome |
| 10 | IC3 via Fabric with approval (US clouds), MD platform, EGM ihbar, CR OIJ mail | Low each | Low–medium | Last; reuse the form-agent |

Not worth building: NL, CN, SG, MY, KN, AE direct filings (no intake for foreigners or no jurisdiction); route these only through the German case.

## 10. Decisions only the user can make

1. **Use his own inbox as Tatort:** name himself as a recipient/witness of each campaign that mailed him (and accept witness summons in Bavaria).
2. **Recipient consent model:** ask phishing.support users to be named as witnesses with postcode (privacy notice change).
3. **Honeypot mailboxes:** set up disclosed research mailboxes to receive campaigns, yes/no.
4. **Russia:** file signed заявления to MVD with his name and address, and approach F6/BI.ZONE/Kaspersky (sanctions check first).
5. **Money:** APWG (US$1,500/yr), GC4C fees, QES service (~€10–40/month), Pingen letters (~€1–3 domestic, more abroad), lawyer for brand-side Klageerzwingung only if a brand asks.
6. **Signatures:** QES subscription for PL/LT, or paper signature workflow for RU/TR/MD.
7. **Public pressure:** petitions and press with his name, after the first case outcome or earlier.

## 11. Open, unverified items

- The operator's court district (AG/LG München I assumed); ZCB postal and e-mail intake.
- Courts' view on recipient of an unsuccessful phishing mail as Verletzter (§ 172) and as Erfolgsort for § 269 "Gebrauchen".
- Contabo per-IP data-centre location; whether Contabo has a Düsseldorf site.
- HK e-Report eligibility for non-residents; MD platform foreign access; JP form foreign use; CR mandatory-prosecution article.
- Sollutium's registered seat (competent Polish prosecutor).
- Russian e-filing validity, MVD UBK postal address, postal service DE→RU, sanctions status of BI.ZONE/F6 counterparties.
- Cloudflare policy on foreign law-enforcement origin requests without MLAT.
- QES API providers' terms; facsimile-signature acceptance per country.
- GC4C fees and BKA participation; NCFTA dues; Microsoft DCU intake address.
