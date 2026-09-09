import { NextResponse } from "next/server";
import { appUser } from "@/lib/app-auth";
import { readSettings, writeSettings } from "@/lib/settings";
import type { Settings } from "@/lib/settings";

/**
 * Never cached. This reads JSON files on the mounted volume that the owner can
 * change at any moment - the roster, the topic rules, the spend ledger - so a
 * cached GET response would show them a stale dashboard after their own edit.
 *
 * Stated precisely, because a stale response during the audit was first blamed
 * on this: the actual cause was the readers handing out their module-level
 * default for mutation (see the clone() note in settings.ts). This marker is
 * correct on its own merits - a response derived from mutable files must not be
 * cached - but it was not what fixed that bug.
 */
export const dynamic = "force-dynamic";

/**
 * The owner's classification rules.
 *
 * Admin-only for the same reason the roster is: topics and sentiment cut points
 * decide what every KPI on the dashboard says, so a member editing them would
 * silently rewrite the numbers for everyone.
 */
async function requireAdmin() {
  const user = await appUser();
  return user?.role === "admin" ? null : NextResponse.json({ error: "Admin access required." }, { status: 403 });
}

export async function GET() {
  const denied = await requireAdmin();
  if (denied) return denied;
  return NextResponse.json(readSettings());
}

export async function POST(request: Request) {
  const denied = await requireAdmin();
  if (denied) return denied;

  const body = await request.json().catch(() => null) as {
    action?: string;
    name?: string;
    rename?: string;
    keywords?: string[];
    sentiment?: Partial<Settings["sentiment"]>;
    view?: Partial<Settings["view"]>;
    reviewId?: string;
    sentimentValue?: string;
    studio?: string;
    url?: string;
    signOff?: string;
    placeId?: string;
    panelUrl?: string;
    payroll?: Record<string, unknown>;
  } | null;

  const action = body?.action;
  if (!action) return NextResponse.json({ error: "An action is required." }, { status: 400 });

  const settings = readSettings();
  const named = (value?: string) => settings.topics.find((topic) => topic.name.toLowerCase() === (value || "").trim().toLowerCase());

  try {
    if (action === "add-topic") {
      const name = (body?.name || "").trim();
      if (name.length < 2) throw new Error("A topic name needs at least two characters.");
      if (named(name)) throw new Error(`There is already a "${name}" topic.`);
      // No keywords means match the topic name itself, which is what the old
      // client-side custom topics did.
      const keywords = Array.isArray(body?.keywords) && body.keywords.length
        ? body.keywords.map((k) => String(k).trim()).filter(Boolean)
        : [name];
      settings.topics.push({ name, keywords });
    } else if (action === "remove-topic") {
      const topic = named(body?.name);
      if (!topic) throw new Error("No topic with that name.");
      settings.topics = settings.topics.filter((entry) => entry !== topic);
    } else if (action === "rename-topic") {
      const topic = named(body?.name);
      const rename = (body?.rename || "").trim();
      if (!topic) throw new Error("No topic with that name.");
      if (rename.length < 2) throw new Error("A topic name needs at least two characters.");
      if (named(rename) && named(rename) !== topic) throw new Error(`There is already a "${rename}" topic.`);
      topic.name = rename;
    } else if (action === "keywords") {
      const topic = named(body?.name);
      if (!topic) throw new Error("No topic with that name.");
      const keywords = Array.isArray(body?.keywords) ? body.keywords.map((k) => String(k).trim()).filter(Boolean) : [];
      if (!keywords.length) throw new Error("A topic needs at least one keyword, or delete the topic instead.");
      topic.keywords = [...new Set(keywords)];
    } else if (action === "sentiment") {
      const next = { ...settings.sentiment, ...body?.sentiment };
      // Overlapping thresholds would make the middle band empty or inverted,
      // and silently reclassify the whole corpus.
      if (Number(next.negativeAtOrBelow) >= Number(next.positiveAtOrAbove)) {
        throw new Error("The Negative threshold has to sit below the Positive one.");
      }
      if (Number(next.textDecidesAtOrBelow) >= Number(next.positiveAtOrAbove)) {
        throw new Error("The point where the text takes over has to sit below the Positive threshold.");
      }
      settings.sentiment = {
        negativeAtOrBelow: Number(next.negativeAtOrBelow),
        positiveAtOrAbove: Number(next.positiveAtOrAbove),
        textDecidesAtOrBelow: Number(next.textDecidesAtOrBelow),
      };
    } else if (action === "view") {
      // The landing filter and the workspace time window. Both were hardcoded,
      // and the filter default - five stars AND an artist named - excluded every
      // 1- and 2-star review from the first screen the owner sees.
      const next = { ...settings.view, ...body?.view };
      const { FILTERS } = await import("@/lib/settings");
      if (!FILTERS.includes(String(next.defaultFilter) as (typeof FILTERS)[number])) {
        throw new Error(`Unknown filter: ${next.defaultFilter}. Choose one of ${FILTERS.join(", ")}.`);
      }
      const days = Number(next.defaultWindowDays);
      if (!Number.isFinite(days) || days < 0 || days > 3650) {
        throw new Error("The default window has to be between 0 (all time) and 3650 days.");
      }
      settings.view = { defaultFilter: String(next.defaultFilter), defaultWindowDays: days };
    } else if (action === "override") {
      const reviewId = (body?.reviewId || "").trim();
      if (!reviewId) throw new Error("Which review?");
      const value = body?.sentimentValue;
      if (value === "Positive" || value === "Neutral" || value === "Negative") settings.overrides[reviewId] = value;
      // Anything else clears it, so the rules take over again.
      else delete settings.overrides[reviewId];
    } else if (action === "add-location") {
      // One action and one write for the whole studio, so a half-added branch
      // cannot exist: a name with no place id shows a sidebar row no sync can
      // ever fill, and a place id with no name has nothing to file reviews
      // under. Both halves are validated before anything is assigned.
      const { cleanPlaceId, cleanReviewPanelUrl, branchNameFromPanelUrl } = await import("@/lib/google-links");
      const { ASSIGNABLE_TONES } = await import("@/lib/settings");
      const { BUSINESS_NAME, branchPlaceIds } = await import("@/lib/branches");

      const panelUrl = cleanReviewPanelUrl((body?.panelUrl || "").trim());
      if (!panelUrl) {
        throw new Error(
          "That is not the reviews panel link. Signed in as the business, search the studio on Google, click \"All Google reviews\", then copy the address bar - it ends in /customers/reviews.",
        );
      }

      const pasted = (body?.placeId || "").trim();
      const placeId = cleanPlaceId(pasted);
      if (!placeId) {
        throw new Error(
          /^\d+$/.test(pasted)
            ? "That looks like the reviews panel id, not the Place ID. A Place ID starts with a letter, usually ChIJ, and comes from Google's Place ID Finder."
            : "That is not a Google Place ID. It starts with a letter, usually ChIJ, and comes from Google's Place ID Finder.",
        );
      }

      const name = (body?.name || branchNameFromPanelUrl(panelUrl, BUSINESS_NAME) || "")
        .replace(/[\r\n]+/g, " ").trim().slice(0, 60);
      if (name.length < 2) throw new Error("Give the studio a name - it is what the sidebar and the filters call it.");
      if (name === "All studios") throw new Error("\"All studios\" names the everything view, so a branch cannot use it.");

      // Checked against the MERGED map, so a clash with a PLACE_IDS branch is
      // caught as well as one with a studio already added here.
      const existing = branchPlaceIds();
      if (existing.some(([branch]) => branch.toLowerCase() === name.toLowerCase())) {
        throw new Error(`There is already a studio called ${name}.`);
      }
      const clash = existing.find(([, id]) => id === placeId);
      if (clash) {
        throw new Error(`That Place ID is already ${clash[0]}. Two studios pointing at one place would show the same reviews twice.`);
      }

      settings.placeIds[name] = placeId;
      settings.reviewPanels[name] = panelUrl;
      // Assigned rather than asked for - "i'm not fussed about colors tbh pick
      // any color i dont care". Cycles, because more studios are possible than
      // globals.css has dot rules for.
      settings.tones[name] = ASSIGNABLE_TONES[Object.keys(settings.tones).length % ASSIGNABLE_TONES.length];
    } else if (action === "sign-off") {
      // One line, and short. It is pasted into a prompt as the literal closing
      // line, so a newline or a paragraph would rewrite the instruction rather
      // than answer it. Empty is allowed and means "measure it from the corpus
      // again", which is what happened before this setting existed.
      const next = (body?.signOff || "").replace(/[\r\n]+/g, " ").trim();
      if (next.length > 40) throw new Error("A sign-off has to be 40 characters or fewer.");
      settings.replySignOff = next;
    } else if (action === "review-panel") {
      // The owner pastes the address-bar URL for one branch's reviews panel.
      // An empty URL clears that branch. Anything that is not the Google panel
      // URL is refused rather than stored, because other members click it.
      const studio = (body?.studio || "").trim();
      if (!studio) throw new Error("Which branch?");
      const pasted = (body?.url || "").trim();
      if (!pasted) {
        delete settings.reviewPanels[studio];
      } else {
        const { cleanReviewPanelUrl } = await import("@/lib/google-links");
        const clean = cleanReviewPanelUrl(pasted);
        if (!clean) {
          throw new Error(
            "That is not the reviews panel link. Open Google signed in as the business, search the studio, click \"All Google reviews\", then copy the address bar - it ends in /customers/reviews.",
          );
        }
        settings.reviewPanels[studio] = clean;
      }
    } else if (action === "payroll") {
      // The payroll section's own settings: the £ per five-star review, the
      // Shopify staff who are not artists, the remembered CSV columns. Partial:
      // only the keys present in the body change.
      const { MAX_RATE, cleanName, cleanNameList, cleanRate } = await import("@/lib/settings");
      const next = body?.payroll ?? {};
      if ("ratePerMention" in next) {
        const raw = next.ratePerMention;
        const cleared = raw === null || raw === "";
        const rate = cleared ? null : cleanRate(raw);
        if (!cleared && rate === null) throw new Error(`The rate has to be a number of pounds between 0 and ${MAX_RATE}.`);
        settings.payroll.ratePerMention = rate;
      }
      if ("noArtist" in next) settings.payroll.noArtist = cleanNameList(next.noArtist);
      if ("columns" in next) {
        const columns = (next.columns && typeof next.columns === "object" ? next.columns : {}) as Partial<Record<"name" | "wages", unknown>>;
        settings.payroll.columns = { name: cleanName(columns.name), wages: cleanName(columns.wages) };
      }
    } else if (action === "reset-topics") {
      const { DEFAULT_SETTINGS } = await import("@/lib/settings");
      // structuredClone, not a shallow spread: the keywords arrays would
      // otherwise still be the seed's own, and the next keyword edit would
      // rewrite the default for the whole process.
      settings.topics = structuredClone(DEFAULT_SETTINGS.topics);
    } else {
      return NextResponse.json({ error: `Unknown action: ${action}` }, { status: 400 });
    }
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Could not update settings." }, { status: 400 });
  }

  writeSettings(settings);
  return NextResponse.json(readSettings());
}
