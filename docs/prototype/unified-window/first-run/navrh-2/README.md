# První spuštění, návrh 2: větvení po přihlášení (12. 12. 2026)

**Návrh: po přihlášení účtem Lazurio rozhoduje, co člověk smí. Host s jedinou vydanou Aplikací jde z odkazu v telefonu rovnou do ní, bez Prostředí, schvalování zařízení, Buddyho, GitHubu, instalace a Tailscale. Kdo nemá nic, dozví se, kdo mu přístup dá. Kdo má Pracovní Prostředí, začíná v Chatu. Kdo má víc možností, vybírá jednou ze seznamu, kde u každé položky vidí, proč ji má.**

Zadání: Matějův směr z 12. 12. (vlákno 0b0ad2d0): „Usecase zákazník může používat vydanou Aplikaci Finance bez vlastního Prostředí, Tailscale i instalace Lazurio App vnímám jako klíčový.“ Podklad je [LZD-0070, Společné rozhraní webu a Lazurio App](https://github.com/LazurioDevelopment/mission-control-data/blob/v3/data/mission-control/reports/2026/12/LZD-0070-spolecne-rozhrani.md) (soukromý repozitář).

Jde jen o návrh. Data jsou smyšlená (Ukázková Organizace, Eva Malá, Aplikace Finance). Původní průchod P1–P5 v `../README.md` zůstává jako reference a nemění se. Nemění se ani schválené snímky 01–14.

## Kde co je

- **`web.html`** (nová stránka): web v telefonu a v prohlížeči, tedy vše, co nepotřebuje Lazurio App, a diagram větvení. Stavy jsou `?state=…`.
- **`../../index.html`** (okno Lazurio App): dva nové stavy `fr-g3` a `fr-g4`. Navíc úprava jen pro stavy prvního spuštění: v úzkém okně stojí Buddy a jeho věta nad polem pro zprávu (třída `fr-window`, schválené stavy ji nemají).

## Větvení (snímek `0-vetveni.png`)

Přihlášení účtem Lazurio → ověření z Auth (členství, účinné role v Aplikacích, přidělená Prostředí podle Auth#291) → přišel člověk přímým odkazem? Když ano, cíl se zachová a ověří se role právě k němu.

| Větev | Kdo to je | Kam dojde | Snímky |
| --- | --- | --- | --- |
| **G1** | Host s přidělenou vydanou Aplikací, bez Prostředí | Odkaz z pozvánky v telefonu vede po přihlášení a ověření role rovnou do Finance. Obecný vstup nabídne jen povolené Aplikace. | `G1-pozvanka-telefon`, `G1-finance-telefon`, `G1-aplikace-pocitac` |
| **G2** | Účet ano, žádná role ani Prostředí | Řekne, že přístup zatím není, kdo ho dává, a nabídne zprávu pro Admina. Nic cizího neukáže. | `G2-bez-pristupu-telefon` |
| **G3** | Jedno Pracovní Prostředí, bez Buddyho | Na počítači v Lazurio App rovnou Chat. Aplikace přes **Pracovat** a návrat do stejného vlákna. V telefonu nabídne povolené Aplikace. | `G3-pracovni-pocitac`, `G3-telefon` |
| **G4** | Víc Prostředí i Aplikací, s Buddym | Jedna volba ve skupinách **Moje práce** a **Aplikace**, u každé položky důvod („Přiděleno vám“, „Sdílené s vaším týmem“, role). | `G4-volba-pocitac`, `G4-telefon`, `G4-uzke-okno` |

**Zvlášť:**
- **E1, seznam nejde načíst:** řekne, že jde o výpadek, ne o práva. Nic neukazuje z paměti a zkouší to znovu samo. Snímek `E1-seznam-nedostupny`.
- **E2, přístup odebrán:** chráněný obsah se zavře, okno řekne proč a nabídne zbývající povolené cíle. Starý odkaz ani pozvánka roli neobnoví. Snímek `E2-pristup-odebran`.

## Co se mění proti P1–P5

- **P1–P3 platí jen pro Prostředí.** Host s Aplikací (G1) krok „Schválení počítače“ nemá a Lazurio App nepotřebuje.
- **Buddy:** v G1, G2 a G3 není. V G4 je a v úzkém okně stojí nad polem pro zprávu, ne přes něj.
- **Volba v G4 vysvětluje důvod**, stejně jako ve společném rozhraní (Moje práce, Aplikace).

## Nejasné a k ověření

- **Telefon a Prostředí (G3, G4):** rozhodnutí 0245 dnes pro vstup do Prostředí chce schválené zařízení v síti a propojený GitHub. Návrh proto v telefonu ukazuje Prostředí jen jako dostupná na schváleném zařízení. Jestli to tak má zůstat, není rozhodnuté. Ověřit s vláknem 904e9170, které drží společné rozhraní.
- **Pozvánka bez dat:** podle podkladu „samotný odkaz nesmí otevřít data“. Návrh ukazuje jen název Aplikace a Organizace. Jestli smí ukázat i Organizaci, rozhodnou vlastníci přihlášení (LZD-0009, LZD-0015).
- **Opakování v E1 po 15 s** je odhad bez opory v kódu.
- **Kdo je Admin** pro „Zkopírovat zprávu pro Admina“ (G2) dnes okno neví, stejně jako v P2 a P5.

## Ověřeno

Doplním po vykreslení: snímky pro telefon (390×844) a počítač (1280×800, okno 1440×900), přetékání do strany, Buddy v úzkém okně a porovnání schválených snímků 01–14.
