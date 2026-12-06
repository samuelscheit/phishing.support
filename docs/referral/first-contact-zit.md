# First contact: ZIT, Generalstaatsanwaltschaft Frankfurt am Main (prepared, not sent)

**Recipient:** Generalstaatsanwaltschaft Frankfurt am Main – Zentralstelle zur Bekämpfung der Internetkriminalität (ZIT), Zeil 42, 60313 Frankfurt am Main, phone +49 69 1367-01.

- **Mail address:** the ZIT publishes no intake address.
    - `verwaltung@gsta.justiz.hessen.de` is the office's published general address (staatsanwaltschaften.hessen.de/datenschutz). It is meant for administrative matters, so the subject asks for forwarding to the ZIT.
    - Copy `presse@gsta.justiz.hessen.de` (named in the ZIT/BKA press releases) as a second way in.
    - Before sending, it is worth one phone call to +49 69 1367-01 to ask for the ZIT's functional mailbox.
- **Send from** `support@phishing.support`.

**Why the ZIT:** the Zentralstelle Cybercrime Bayern replied on the first contact. In substance:

- it needs a link to Bavaria, normally where the victims live;
- it welcomes the takedowns.

The ZIT handles cases of nationwide importance with the BKA, for example Kratos (PhaaS, 2026) and SEVA (money laundering, Nov 2026). These include cases where no German local jurisdiction is established yet.

**Facts behind the numbers** (production database, 06.12.2026):

- **Volume since 01.01.2026:**
    - 577 websites and 125 phishing mails reported as phishing;
    - about 930 takedown reports to providers (submitted, partly submitted or awaiting the provider).
- **Clustering:** 24 campaigns have at least 3 sites. The largest are:
    - TikTok coin top-up, Vietnamese, 161 sites;
    - casino registration, 39;
    - Cloudflare/OKX, 33;
    - Google sign-in, 32;
    - Meta page restriction, 29.
- **Where the reported sites run:**
    - Cloudflare fronts 324. Cloudflare named the real host for 39 of them, among them hosts in Great Britain, Poland, Moldova, Malaysia, St. Kitts and Nevis and Germany.
    - About 80 run directly on US clouds (Render, Google, Amazon, Vercel and others).
    - About 25 run in Hong Kong.
    - 13 run behind Qrator, a protection proxy with a UAE network.
    - **About 12 run on servers in Germany:**
        - directly at Contabo, IONOS, Synlinq, Datalix, Kyonix and others (about 10);
        - via Cloudflare at Informaten (2).
- **The example campaign** (`https://phishing.support/campaigns/381039186385310339`, "Fake Meta page-access restriction notice"):
    - 29 sites on `*.onrender.com/help` between 15.11. and 19.11.2026, the same kit files on every site;
    - lure in the visitor's own language (German, Dutch and Swedish seen);
    - the visit of 17.11.2026 is recorded with an RFC 3161 timestamp: the site asks for name, page name, e-mail, phone, password and a one-time code, and sends them by POST to its own `/api/send`.

**Before sending:**

- Check the Meta campaign numbers on the campaign page.
- Make sure the archive link works: it is linked, not attached.

---

**Betreff:** Bitte um Weiterleitung an die ZIT – phishing.support: Phishing-Kampagnen ohne örtlichen Tatort, Bitte um Ansprechpartner

Sehr geehrte Damen und Herren,

ich bitte um Weiterleitung dieser Nachricht an die Zentralstelle zur Bekämpfung der Internetkriminalität (ZIT).

phishing.support ist ein unabhängiger, nicht kommerzieller Dienst gegen Phishing. Er wird von mir, Samuel Scheit, betrieben und privat finanziert. Wir erkennen Phishing-Websites, sichern sie als Beweis und lassen sie von Hostern, Registraren und CDN-Anbietern sperren. Seit Januar 2026 haben wir 577 Phishing-Websites und 125 Phishing-Mails bestätigt und dazu rund 930 Sperrmeldungen an Anbieter geschickt.

**Warum wir uns an Sie wenden**

Sperrungen schützen kurzfristig, ziehen aber niemanden zur Verantwortung. Wenige Stunden später steht dieselbe Seite unter neuer Adresse wieder online. Wir sehen dieselben Täter immer wieder, erkennbar an identischen Programmdateien, denselben Sammelservern und denselben Telegram-Bots. Wir möchten erreichen, dass gegen sie ermittelt wird.

Zunächst haben wir uns an die Zentralstelle Cybercrime Bayern gewandt, weil der Dienst aus dem Landkreis München betrieben wird. Die ZCB hat freundlich geantwortet: Sie benötigt einen Bezug zu Bayern, in der Regel den Wohnsitz von Geschädigten. Den können wir meist nicht liefern. Wir erkennen Kampagnen früh und lassen sie sperren, deshalb kennen wir keine einzelnen Geschädigten. Täter und Infrastruktur sitzen überwiegend im Ausland, die Seiten richten sich aber auch an Nutzer in Deutschland. Die Sperrungen hat die ZCB ausdrücklich begrüßt.

Für Kampagnen dieser Art, also bundesweit relevant, ohne bekannten örtlichen Tatort und mit Infrastruktur in mehreren Staaten, scheint uns die ZIT die passende Stelle zu sein. Deshalb fragen wir bei Ihnen an.

**Ein Beispiel**

Zwischen dem 15. und 19.11.2026 haben wir 29 Phishing-Seiten derselben Kampagne erfasst, alle beim US-Hoster Render, jede mit denselben Programmdateien. In der ersten Welle kam etwa alle zehn Minuten eine neue Subdomain hinzu. Die Seiten geben sich als Meta (Facebook) aus und melden jedem Besucher in seiner Sprache, seine Seite sei gesperrt; wir haben sie auf Deutsch, Niederländisch und Schwedisch gesehen. Unser System hat eine Seite mit Testwerten durchlaufen. Sie fragt nacheinander Name, Seitenname, E-Mail-Adresse, Telefonnummer, Passwort und einen Einmalcode ab und schickt diese Daten an ihren eigenen Server. Der Ablauf ist Schritt für Schritt protokolliert und mit dem Zeitstempel einer unabhängigen Zeitstempelstelle gesichert.

Die Übersicht der Kampagne mit allen Seiten, Bildschirmfotos jedes Schritts und dem Stand der Sperrungen: https://phishing.support/campaigns/381039186385310339
Das Beweisarchiv (ZIP, Texte auf Englisch): https://phishing.support/campaigns/381039186385310339/evidence.zip

Größere Kampagnen haben wir ebenfalls gebündelt, etwa 161 Seiten einer vietnamesischsprachigen TikTok-Kampagne, 33 Seiten mit Cloudflare- und OKX-Fälschungen sowie 32 gefälschte Google-Anmeldeseiten.

**Wo die Infrastruktur steht**

Von den gemeldeten Seiten laufen gut die Hälfte hinter Cloudflare. Etwa 80 laufen direkt bei US-Cloudanbietern (Render, Google, Amazon, Vercel), etwa 25 bei Hostern in Hongkong. Den echten Hoster hinter Cloudflare erfahren wir aus Cloudflares Antwort auf unsere Meldung. Darunter sind auffällig häufig kleine Hoster in Großbritannien, Polen, Moldau, Malaysia sowie St. Kitts und Nevis, die sich auf solche Kunden spezialisiert zu haben scheinen. Rund ein Dutzend Seiten lief auf Servern in Deutschland.

Fast alle diese Anbieter haben einen Adressaten in der EU. Kunden-, Zahlungs- und Zugriffsdaten wären damit über eine Europäische Herausgabeanordnung (VO (EU) 2023/1543) erreichbar – sowohl um die jeweiligen Serverkunden zu identifizieren als auch um Täter zu ermitteln, die einen fremden Server kompromittiert haben. Unser Dossier nennt das je Anbieter.

**Was wir liefern können**

Wir wissen, dass die ZIT gebündelte Verfahren führt und keine Einzelanzeigen sammelt. Deshalb bieten wir zwei Formen an:

- einen laufenden, maschinenlesbaren Datenfeed aller bestätigten Phishing-Seiten und Kampagnen (MISP/STIX oder CSV), aus dem Sie selbst auswählen, was für ein Verfahren taugt;
- auf Ihre Anforderung je Kampagne eine Strafanzeige gegen Unbekannt.

Die Anzeige enthält:

- alle Seiten mit Zeitpunkt, Registrar, Hoster und Stand der Sperrung;
- die Merkmale, die die Seiten verbinden: identische Programmdateien, derselbe Telegram-Bot oder Sammelserver, an den die Eingaben gehen, dieselben Zahlungsempfänger;
- für jeden Anbieter, welche Daten dort liegen, welches Unternehmen sie vertraglich hält und auf welchem Weg sie sich erreichen lassen (Herausgabeanordnung an den EU-Adressaten, Sicherungsersuchen über die 24/7-Kontaktstelle);
- nach Staaten geordnet, wo Server, Vertragspartner und Netzbetreiber sitzen.

Jede Seite sichern wir automatisiert mit einem eigenen Browser:

- Netzwerk-Mitschnitt;
- Bildschirmfoto jedes Schritts mit eingeblendeter URL und Uhrzeit;
- Manifest mit den SHA-256-Prüfsummen aller Dateien;
- RFC-3161-Zeitstempel einer unabhängigen Zeitstempelstelle über dieses Manifest.

Wir rufen dabei nur öffentlich erreichbare Inhalte ab und geben ausschließlich eigens erzeugte Testwerte ein. Die Originale bewahren wir unbefristet auf. Neue Seiten einer Kampagne würden wir als Nachtrag unter Ihrem Aktenzeichen schicken. Ich stehe als Zeuge zur Verfügung.

**Unsere Fragen**

1. Übernimmt die ZIT Kampagnen dieser Art, bei denen kein örtlicher Tatort in Deutschland bekannt ist, die sich aber auch an Nutzer in Deutschland richten – insbesondere um Anfragen an die Serverbetreiber, Hoster und Registrare zu stellen, damit die Kunden hinter den Servern bzw. die Täter, die einen Server gekapert haben, ermittelt werden? Falls nicht: Welche Stelle wäre aus Ihrer Sicht zuständig, oder empfehlen Sie, die Bestimmung des Gerichtsstands nach § 13a StPO anzuregen?
2. Für die Seiten, die auf Servern in Deutschland liefen: Sollen wir diese an die Staatsanwaltschaft am Serverstandort richten, oder bündeln Sie solche Fälle, wenn sie zu einer größeren Kampagne gehören?
3. Können Sie uns eine Ansprechperson oder ein Funktionspostfach für Anzeigen und Nachträge nennen?
4. Ab welcher Größe ist eine Kampagne für Sie relevant, etwa nach Zahl der Seiten, Dauer, gemeinsamen Telegram-Bots oder Zahlungsempfängern? Dann schicken wir nur, was Ihren Kriterien entspricht.
5. Sollen wir bei Kampagnen, zu denen ein Verfahren läuft, Sperrmeldungen an Anbieter auf Ihren Wunsch zurückhalten oder mit Ihnen abstimmen? Eine Sperrung warnt die Täter.
6. Ist der Datenfeed für Sie nutzbar, und in welchem Format (MISP, STIX/TAXII, CSV)? Für Anzeigen sind CSV-Anhänge mit allen Seiten und Prüfsummen sowie ein ZIP-Archiv über einen Download-Link vorgesehen.
7. Sollen wir die Anbieter um vorsorgliche Datensicherung bitten, sobald ein Aktenzeichen vorliegt? Manche löschen Kundendaten schon 30 Tage nach Vertragsende.
8. Wäre Ihnen ein vorbereiteter Anhang je Staat hilfreich, mit der dort gelegenen Infrastruktur und den Angaben, die eine Herausgabeanordnung, ein Sicherungsersuchen oder ein Ersuchen um Übernahme der Strafverfolgung braucht? Wenn ja, in welcher Form und Sprache?

Gern stellen wir den Dienst auch in einem kurzen Telefonat oder einer Videokonferenz vor.

Mit freundlichen Grüßen

Samuel Scheit \
phishing.support – https://phishing.support \
[Straße Hausnummer] \
[PLZ Ort] \
Telefon: [Telefon]
