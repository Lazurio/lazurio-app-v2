# První spuštění v novém okně (návrh k v2#5)

**Návrh: od nové instalace k průvodci Prostředí vedou tři kroky se stejnou kartou uprostřed okna. Okno v nich řekne, kolikátý krok to je a kdo ho udělá. Když má člověk jedno Prostředí, otevře se samo i s průvodcem. V okně tak stačí jedno kliknutí, a když má Prostředí víc, dvě.**

Snímky jsou stavy prototypu `../index.html` (`?state=fr-…`). Schválené snímky 01–14 se nemění: nové stavy mají vlastní třídy `fr-*` a staré stavy je nepoužívají. Je to návrh vzhledu bez kódu aplikace.

## Snímky

| Snímek                      | Stav        | Co ukazuje                                                                                                                                                                                                 |
| --------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `P1-prihlaseni.png`         | `fr-signin` | Krok 1 ze 3. Jedno přihlášení do Lazuria ve vašem prohlížeči (aplikace přihlašuje nativně, RFC 8252) a předem celá cesta: účet, schválení počítače, Prostředí. Odkaz pro jiný prohlížeč jako na snímku 10. |
| `P2-schvaleni-pocitace.png` | `fr-device` | Krok 2 ze 3. Čeká se na Admina Organizace, okno se ptá samo a člověk nic nehledá.                                                                                                                          |
| `P3-vic-prostredi.png`      | `fr-choose` | Krok 3 ze 3 při víc Prostředích. Jedna volba místo Přehledu Organizace, doporučené Prostředí je vyznačené.                                                                                                 |
| `P4-pruvodce-prostredi.png` | `fr-guide`  | Prostředí se otevře rovnou v průvodci jako první vlákno Chatu. Buddy se ukáže až teď a řekne jednu větu.                                                                                                   |
| `P5-zadne-prostredi.png`    | `fr-empty`  | Krok 3 ze 3, když zatím žádné Prostředí není. Řekne, kdo ho přidělí, a že se pak otevře samo.                                                                                                              |

## Průchod a počet kliknutí

|                             | Alpha (podle v2#5)                                                                                     | Návrh                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| Přihlášení v okně           | Tři různá přihlášení (účet Lazurio, potvrzení sítě, Přehled), u žádného není jasné, k čemu je          | Jedno přihlášení s krokem „1 ze 3“, potvrzení sítě je krok 2 bez přihlášení                     |
| Po přihlášení               | Přehled Organizace: najít Organizaci, případně obnovit seznam, otevřít Prostředí, v něm najít průvodce | Jedno Prostředí se otevře samo v průvodci, víc Prostředí znamená jednu volbu                    |
| Kliknutí v okně do průvodce | Odhadem 4–6 (Organizace, Obnovit, Prostředí, Začínáme), přesný průchod Alphy zatím nikdo nezapsal      | 1 (Přihlásit se), při víc Prostředích 2                                                         |
| Čekání na něco mimo okno    | Bez vysvětlení                                                                                         | Jedna věta, kdo to udělá a že okno pokračuje samo (P2, P5)                                      |
| Účet AI                     | Další přihlášení, které vypadá jako přihlášení do Lazuria                                              | Krok průvodce „Připojte svůj účet AI“, okno předem řekne, že se otevře stránka poskytovatele AI |

Kliknutí na stránkách přihlášení samotných (například dvoufázové ověření) se nepočítají, ty jsou stejné všude.

## Kde se dá zabloudit a co s tím návrh dělá

- **Mezi přihlášeními:** P1 předem vyjmenuje celou cestu a slíbí, že další přihlášení do Lazuria už nepřijde. Jediné další je účet AI a ten je v průvodci pojmenovaný.
- **Během čekání na schválení (snímek 14 dnes):** dnes je tu tlačítko „Zkontrolovat stav“ a člověk neví, jestli má něco dělat. P2 říká „Nemusíte nic dělat“, kdo schvaluje a že se okno ptá samo. Hlavní akce je zpráva pro Admina, ne kontrola.
- **Prázdný stav (snímek 13 dnes):** dnes nabízí „Otevřít Přehled Organizace“ a „Obnovit seznam“, takže člověk hledá v Přehledu sám. P5 ukazuje, že přihlášení i počítač jsou hotové, kdo Prostředí přidělí, a že se pak otevře samo.
- **Volba Prostředí:** P3 ukáže tři karty s druhem a Organizací, doporučené je orámované. Týmové Prostředí předem řekne, že okno bude v modrém rámu (0248).
- **Buddy:** dokud není otevřené žádné Prostředí, není na okně. Pracuje v Osobním Prostředí a před ním by neměl co nabídnout. Poprvé se ukáže s jednou větou (P4).

## Co návrh potřebuje mimo okno (k ověření, ne hotové)

- **Seznam Prostředí z Auth** (`HumanAndMachine-ai/Auth#291`): podle něj okno pozná, že je Prostředí právě jedno, a otevře ho samo. Doporučené Prostředí v P3 je jen návrh: zatím není rozhodnuté, podle čeho ho Auth určí.
- **Stav schválení počítače bez ručního obnovení:** P2 a P5 počítají s tím, že okno se samo ptá (v návrhu každých 15 s). Odkud ten stav okno čte, je otevřené.
- **Průvodce jako první vlákno Chatu:** dnes je průvodce stránka v Prostředí. Jestli ho Prostředí umí poslat jako první zprávu, nebo zůstane stránkou v pravém panelu, rozhodne kolo s Chatem.
- **Krok „Připojte svůj účet AI“ (P4)** platí jen tam, kde si člověk AI připojuje sám. V Organizaci, která AI zajišťuje sama, krok odpadá a průvodce místo něj ukáže „AI zajišťuje vaše Organizace“.
- **„Zkopírovat zprávu pro Admina“** je nové tlačítko. Kdo je Admin Organizace a kam mu zprávu poslat, dnes okno neví.
- **Buddyho věta v úzkém okně:** v okně širokém 680 px zakryje bublina pravou část pole pro zprávu, stejně jako sám Buddy na snímku 05. Návrh: věta zmizí po prvním kliknutí nebo psaní. Kam ho přesunout, je otázka vzhledu Buddyho, ne prvního spuštění.

## Ověřeno

Snímky jsou vykreslené v Chromiu (1440×900 @2x, `reducedMotion: reduce`, `cs-CZ`) a žádný se neposouvá do strany (`overflowX=false`). P4 je zkontrolovaný i v šířce 680 px. Snímky 01–14 vykreslené z upraveného `index.html` jsou pixel po pixelu shodné s uloženými PNG, takže se schválené snímky nezměnily.

## Mimo rozsah

- Vzhled stránek přihlášení samotných (Lazurio Auth) a stránky poskytovatele AI.
- Snímky 13 a 14 zůstávají, jak jsou. Návrh je ukazuje jako stav po prvním spuštění. Jestli je P2 a P5 při prvním spuštění nahradí, rozhodne Matěj.
