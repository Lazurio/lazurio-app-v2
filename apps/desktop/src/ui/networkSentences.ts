import type { AppStatus } from "../shared/bridge.ts";
import { networkBarStep, type NetworkBarStep, type NetworksProblem } from "../shared/networkBar.ts";
import type { Text } from "./messages.ts";

// The sentences about the latest read of the person's networks, for the "network" page,
// the status column and the main process's "What to do" dialog.
const namesOf = (names: ReadonlyArray<string>): string => names.join(", ");

// Why the latest read of the person's networks was not taken, as one short sentence.
export const notReadSentence = (problem: NetworksProblem, words: Text): string =>
  `${words.networkBarSteps.notRead} ${words.networkBarSteps.notReadBecause[problem.code].replace(
    "{names}",
    namesOf(problem.tailnets),
  )}`;

// The networks the latest read left out, as one short sentence.
export const skippedSentence = (skipped: ReadonlyArray<string>, words: Text): string =>
  (skipped.length === 1
    ? words.networkBarSteps.skippedOne
    : words.networkBarSteps.skippedMany
  ).replace("{names}", namesOf(skipped));

// The networks routed by their control server's suffix, as one short sentence.
export const byControlServerSentence = (names: ReadonlyArray<string>, words: Text): string =>
  words.networksByControlServer.replace("{names}", namesOf(names));

export const signOutUnfinishedSentence = (
  variant: AppStatus["signOutUnrevoked"],
  text: Text,
): string => {
  const words = text.networkBarSteps;
  if (variant === "blocked") return words.signOutBlocked;
  if (variant === "unsaved") return words.signOutUnsaved;
  return variant === "retrying" ? words.signOutUnfinishedRetrying : words.signOutUnfinishedExpires;
};

// "What to do" for the networks, the explanation under the strip label's "?": for a read not taken
// its reason, for networks left out which ones, for a read under way or a list without a network
// that, before the sign-in with the built-in network joined that it brings the person's own, and
// otherwise the Organization's network that is not set up.
export const networkHelpOf = (
  status: Pick<
    AppStatus,
    | "tailnetSource"
    | "account"
    | "networksProblem"
    | "networksSkipped"
    | "tailnets"
    | "networksWaitForSignIn"
    | "otherAccount"
    | "signOutUnrevoked"
  >,
  text: Text,
): { readonly message: string; readonly detail: string } => {
  const step = networkBarStep(status);
  if (step === "sign-out-unfinished") {
    return {
      message: text.networkBarSteps.signOutUnfinished,
      detail: signOutUnfinishedSentence(status.signOutUnrevoked, text),
    };
  }
  if (step === "other-account") {
    const name =
      status.otherAccount === undefined || status.otherAccount === "" ? "?" : status.otherAccount;
    return {
      message: text.networkBarSteps.otherAccount,
      detail: text.networkBarSteps.otherAccountHelp.replace("{name}", name),
    };
  }
  if (step === "not-read" && status.networksProblem !== null) {
    return {
      message: notReadSentence(status.networksProblem, text),
      detail: text.networkNotReadHelp,
    };
  }
  if (step === "skipped") {
    return {
      message: skippedSentence(status.networksSkipped, text),
      detail: text.networkSkippedHelp,
    };
  }
  if (step === "empty") {
    return { message: text.networkBarSteps.empty, detail: text.networkEmptyHelp };
  }
  // Networks that wait for the sign-in exist; they are not missing (SignedOutNetworks).
  if (status.networksWaitForSignIn === true) {
    return { message: text.networkBarSteps.ownNetworks, detail: text.networksSignInHint };
  }
  const message =
    step === "reading"
      ? text.networkBarSteps.reading
      : (step === "sign-in" || step === "sign-in-again") && status.tailnets.length > 0
        ? text.networkBarSteps.ownNetworks
        : text.page.networkTitle;
  return { message, detail: text.networkMissing };
};

// What the strip's bubble says about the networks. A sign-in and a sign-in again share one
// sentence, true for both: a session without the networks' scope is signed in, yet finds no
// networks until it signs in again.
export const networkBubbleSentence = (
  step: NetworkBarStep,
  network: { readonly signingIn: boolean; readonly failed: boolean },
  status: Parameters<typeof networkHelpOf>[0],
  text: Text,
): string => {
  if (network.signingIn) return text.networkBarSteps.signingIn;
  if (step === "sign-out-unfinished") return networkHelpOf(status, text).detail;
  if ((step === "sign-in" || step === "sign-in-again") && !network.failed) {
    return text.tabs.bubble.networkSignIn;
  }
  if (step === "empty") return `${text.networkBarSteps.empty} ${text.networkEmptyHelp}`;
  return networkHelpOf(status, text).message;
};
