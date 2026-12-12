# První spuštění, návrh 2: větvení po přihlášení (12. 12. 2026)

**Návrh: po přihlášení účtem Lazurio rozhoduje, co člověk smí. Host s jedinou vydanou Aplikací jde z odkazu v telefonu rovnou do ní, bez Prostředí, schvalování zařízení, Buddyho, GitHubu, instalace a Tailscale. Kdo nemá nic, dozví se, kdo mu přístup dá. Kdo má Pracovní Prostředí, začíná v Chatu. Kdo má víc možností, vybírá jednou ze seznamu, kde u každé položky vidí, proč ji má.**

Zadání: Matějův směr z 12. 12. (vlákno 0b0ad2d0): „Usecase zákazník může používat vydanou Aplikaci Finance bez vlastního Prostředí, Tailscale i instalace Lazurio App vnímám jako klíčový.“ Podklad je [LZD-0070, Společné rozhraní webu a Lazurio App](https://github.com/LazurioDevelopment/mission-control-data/blob/v3/data/mission-control/reports/2026/12/LZD-0070-spolecne-rozhrani.md) (soukromý repozitář).

Jde jen o návrh. Data jsou smyšlená (Ukázková Organizace, Eva Malá, Aplikace Finance). Původní průchod P1–P5 v `../README.md` zůstává jako reference a nemění se. Nemění se ani schválené snímky 01–14.

## Kde co je

- **`web.html`** (nová stránka): web v telefonu a v prohlížeči, tedy vše, co nepotřebuje Lazurio App, a diagram větvení. Stavy jsou `?state=…`.
- **`../../index.html`** (okno Lazurio App): dva nové stavy `fr-g3` a `fr-g4`. Navíc úprava jen pro stavy prvního spuštění: v úzkém okně stojí Buddy a jeho věta nad polem pro zprávu (třída `fr-window`, schválené stavy ji nemají).

## Větvení (snímek `0-vetveni.png`)

Přihlášení účtem Lazurio → ověření z Auth (členství, účinné role v Aplikacích, přidělená Prostředí podle Auth#291) → přišel člověk přímým odkazem? Když ano, cíl se zachová a ověří se role právě k němu.

| Větev  | Kdo to je                                         | Kam dojde                                                                                                                                                                                | Snímky                                                             |
| ------ | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| **G1** | Host s přidělenou vydanou Aplikací, bez Prostředí | Odkaz v telefonu vede po přihlášení a ověření role rovnou do Finance. Před přihlášením neukazuje názvy. Obecný vstup nabídne jen povolené Aplikace.                                      | `G1-pozvanka-telefon`, `G1-finance-telefon`, `G1-aplikace-pocitac` |
| **G2** | Účet ano, žádná role ani Prostředí                | Řekne, že přístup zatím není, kdo ho dává, a nabídne zprávu pro Admina. Nic cizího neukáže.                                                                                              | `G2-bez-pristupu-telefon`                                          |
| **G3** | Jedno Pracovní Prostředí, bez Buddyho             | Na počítači v Lazurio App rovnou Chat. Aplikace přes **Pracovat** a návrat do stejného vlákna. Telefon mimo síť Prostředí nabídne povolené Aplikace a u Prostředí řekne, kde ho otevřít. | `G3-pracovni-pocitac`, `G3-telefon`                                |
| **G4** | Víc Prostředí i Aplikací, s Buddym                | Jedna volba ve skupinách **Moje práce** a **Aplikace**, u každé položky důvod („Přiděleno vám“, „Sdílené s vaším týmem“, role).                                                          | `G4-volba-pocitac`, `G4-telefon`, `G4-uzke-okno`                   |

**Zvlášť:**

- **E1, seznam nejde načíst:** řekne, že jde o výpadek, ne o práva. Nic neukazuje z paměti a zkouší to znovu samo. Snímek `E1-seznam-nedostupny`.
- **E2, přístup odebrán:** chráněný obsah se zavře, okno řekne proč a nabídne zbývající povolené cíle. Starý odkaz ani pozvánka roli neobnoví. Snímek `E2-pristup-odebran`.

## Co se mění proti P1–P5

- **P1–P3 platí jen pro Prostředí.** Host s Aplikací (G1) krok „Schválení počítače“ nemá a Lazurio App nepotřebuje.
- **Buddy:** v G1, G2 a G3 není. V G4 je a v úzkém okně stojí nad polem pro zprávu, ne přes něj.
- **Volba v G4 vysvětluje důvod**, stejně jako ve společném rozhraní (Moje práce, Aplikace).

## Nejasné a k ověření

Výklad podkladu od vlákna 904e9170 (12. 12.):

- **Telefon a Prostředí (G3, G4):** telefon sám může být schváleným zařízením. Když je ve správné síti a člověk splňuje podmínky, otevře své povolené Pracovní i Týmové Prostředí přes HTTPS. Dnes jde přes Tailscale a web, cílově přes mobilní Lazurio App (T10). Platí 0245, cíl je LazurioDevelopment/mission-control-data#630, viz 0246 a 0247. Snímek G3 proto ukazuje běžný telefon mimo síť Prostředí s větou „Toto Prostředí otevřete na schváleném zařízení připojeném k síti Organizace.“, a to jen u Prostředí, ke kterému má člověk oprávnění. G4 ukazuje telefon, který schválené zařízení v síti je. G1 žádné položky Prostředí nemá.
- **Pozvánka před přihlášením (G1): nejasné.** „Pozvánka ukáže zamýšlený cíl“ neurčuje, kdy a jestli veřejně. Do vyjasnění s garanty přihlášení (LZD-0009, LZD-0015) návrh ukazuje jen „Máte pozvánku do Aplikace. Přihlaste se účtem Lazurio.“ Názvy Aplikace a Organizace se ukážou po ověření příjemce a cíle, data až po ověření členství a role. Neplatný, odvolaný nebo přeposlaný odkaz nic dalšího neprozradí.
- **Odkaz do přidělené Aplikace a pozvánka ke členství jsou dvě různé věci.** Pozvánka ke členství podle návrhu Auth B1 (`docs/members-without-github.md`) po přihlášení zakládá jen žádost, ne roli. Přímý návrat do Aplikace (G1) platí pro člověka, který už platnou roli má.
- **Opakování v E1 po 15 s** je odhad bez opory v kódu.
- **Kdo je Admin** pro „Zkopírovat zprávu pro Admina“ (G2) dnes okno neví, stejně jako v P2 a P5.

## Ověřeno

- **Vykreslení:** Chromium přes `tezka-kontrola`, `reducedMotion: reduce`, `cs-CZ`, @2x. Telefon 390×844, počítač v prohlížeči 1280×800, okno Lazurio App 1440×900, úzké okno 680×860. Žádný snímek nepřetéká do strany (`overflowX=false` u všech).
- **Buddy v úzkém okně:** `P4-uzke-okno-buddy.png` (P4 v 680 px) a `G4-uzke-okno.png`. Buddy stojí nad polem pro zprávu a nic nezakrývá. Jeho úvodní věta se v úzkém okně neukazuje, řekne ji až po kliknutí. Platí jen pro stavy prvního spuštění (`fr-window`).
- **Schválené snímky se nezměnily:** 01–14 a P1–P5 vykreslené z této větve (včetně `vp fmt`) jsou pixel po pixelu shodné s uloženými PNG.
- **Formát:** `vp fmt --check` na celém repozitáři prošel.
- **Neověřeno na skutečném telefonu:** dotyk, klávesnice, výřez displeje ani zoom polí. Emulace prohlížeče je nezobrazí.
