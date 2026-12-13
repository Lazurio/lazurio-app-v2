import type { Locale } from "./messages.ts";

interface FirstRunText {
  readonly step: string;
  readonly title: string;
  readonly lead: string;
  readonly steps: ReadonlyArray<readonly [string, string]>;
  readonly signIn: string;
  readonly copy: string;
  readonly note: string;
  readonly waiting: string;
  readonly copying: string;
  readonly copied: string;
  readonly copyAgain: string;
  readonly copyFailed: string;
}

export const firstRunText: Record<Locale, FirstRunText> = {
  cs: {
    step: "Krok 1 ze 3 · Účet Lazurio",
    title: "Přihlaste se do Lazuria",
    lead: "Přihlášení se otevře ve vašem prohlížeči. Pak se vrátíte sem a podle svého přístupu můžete pokračovat do Chatu, Prostředí nebo Aplikací Organizace.",
    steps: [
      ["Účet Lazurio", "Teď · přihlášení do Lazuria"],
      ["Schválení tohoto počítače", "Pokud je potřeba, schválí ho Admin Organizace"],
      ["Vaše Prostředí a jeho průvodce", "Pokud máte více Prostředí, vyberete si jedno"],
    ],
    signIn: "Přihlásit se",
    copy: "Kopírovat odkaz přihlášení",
    note: "Pokud si AI připojujete sami, průvodce vás později pošle na stránku poskytovatele AI. Tam se přihlásíte účtem u poskytovatele.",
    waiting: "Dokončete přihlášení v prohlížeči.",
    copying: "Připravuji odkaz pro jiný prohlížeč…",
    copied:
      "Odkaz je zkopírovaný. Otevřete ho v jiném prohlížeči. I když se poslední stránka nenačte, zkopírujte celou její adresu a vložte ji sem.",
    copyAgain: "Zkopírovat znovu",
    copyFailed: "Odkaz se nepodařilo zkopírovat. Zkuste to znovu.",
  },
  en: {
    step: "Step 1 of 3 · Lazurio account",
    title: "Sign in to Lazurio",
    lead: "Sign in through your browser, then return here. Your access determines which Chat, Environments and Organization Apps you can open.",
    steps: [
      ["Lazurio account", "Now · sign in to Lazurio"],
      ["Approve this computer", "Your Organization Admin approves it if needed"],
      ["Your Environment and its guide", "If you have several Environments, choose one"],
    ],
    signIn: "Sign in",
    copy: "Copy sign-in link",
    note: "If you connect your own AI account, the guide will take you to your AI provider’s website later. Sign in there with your provider account.",
    waiting: "Finish signing in through your browser.",
    copying: "Preparing a link for another browser…",
    copied:
      "Link copied. Open it in another browser. Even if the last page does not load, copy its full address and paste it here.",
    copyAgain: "Copy again",
    copyFailed: "Could not copy the link. Try again.",
  },
};
