import { NextResponse } from "next/server";
import { appUser } from "@/lib/app-auth";
import { readWorkspace } from "@/lib/store";
import { readRoster, matchArtists } from "@/lib/artists";
import { replyStyle, styleBrief } from "@/lib/reply-style";
import { readSettings } from "@/lib/settings";

/**
 * Drafts a reply to one review, in the studio's own voice.
 *
 * Reads files on the volume that change under it, same as every other route
 * here. See the note in /api/data.
 */
export const dynamic = "force-dynamic";

const MODEL = process.env.REPLY_MODEL || "claude-sonnet-5";
/** A reply is a short paragraph. This is a ceiling, not a target. */
const MAX_TOKENS = 400;

export async function POST(request: Request) {
  const user = await appUser();
  if (!user) return NextResponse.json({ error: "Sign in required." }, { status: 401 });

  const body = await request.json().catch(() => null) as { reviewId?: string | number } | null;
  const reviewId = body?.reviewId;
  if (reviewId === undefined || reviewId === null || reviewId === "") {
    return NextResponse.json({ error: "No review was named." }, { status: 400 });
  }

  const workspace = readWorkspace();
  const review = workspace.reviews.find((stored) => String(stored.id) === String(reviewId));
  if (!review) return NextResponse.json({ error: "That review is not in the store." }, { status: 404 });

  // Nothing to suggest where the studio has already spoken. The dashboard hides
  // the button in that case; this is the server saying the same thing, because
  // a stale page could still ask.
  if (review.replyText && review.replyText.trim()) {
    return NextResponse.json({ error: "This review already has a reply.", replyText: review.replyText }, { status: 409 });
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return NextResponse.json(
      { error: "Reply suggestions need ANTHROPIC_API_KEY set on the server. Nothing was sent and nothing was charged." },
      { status: 503 },
    );
  }

  // The sign-off is the owner's choice, not something measured: the corpus is
  // split 153 to 143 between two wordings, so there is nothing to derive.
  const settings = readSettings();
  // The roster decides who counts as a piercer, so the draft can thank the
  // right person by name instead of guessing from the text.
  const roster = readRoster();
  const named = matchArtists(review.text, roster, review.studio);

  // Style comes from the studio's own replies, weighted towards ones written to
  // a similar rating. With none stored the brief says so rather than inventing
  // a voice - see styleBrief.
  const style = replyStyle(
    workspace.reviews.map((stored) => ({ ...stored, artists: matchArtists(stored.text, roster, stored.studio) })),
    review.rating,
  );

  const examples = style.examples
    .map((example, index) => `Example ${index + 1} (${example.rating}★)\nReview: ${example.review}\nTheir reply: ${example.reply}`)
    .join("\n\n");

  const system = [
    "You draft replies to Google reviews on behalf of Tish Lyon, a piercing and jewellery studio with five branches in the UK.",
    "You are writing as the studio, for the reviewer and for everyone who reads the review later.",
    "",
    styleBrief(style, settings.replySignOff),
    "",
    "Rules that hold regardless of style:",
    "- British English.",
    "- Never invent facts: no offers, no discounts, no appointments, no claims about what happened that the review does not state.",
    "- Never apologise for something the review did not raise.",
    "- For a negative review, acknowledge the specific thing they raised and invite them to continue privately. Do not argue and do not explain the studio's side.",
    "- No hashtags, no marketing slogans, no 'we value your feedback'.",
    "- Output the reply text only. No preamble, no quotation marks around it, no sign-off placeholder like [Name].",
  ].join("\n");

  const prompt = [
    examples ? `Replies this studio has actually written:\n\n${examples}\n\n---\n` : "",
    `Now draft a reply to this review.`,
    `Branch: ${review.studio}`,
    `Reviewer: ${review.author}`,
    `Rating: ${review.rating || "no rating"} out of 5`,
    named.length ? `Piercer named in the review: ${named.join(", ")}` : "The review names no piercer.",
    `Review: ${review.text || "(no written review, rating only)"}`,
  ].join("\n");

  try {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: MAX_TOKENS,
        system,
        messages: [{ role: "user", content: prompt }],
      }),
      cache: "no-store",
    });

    if (!response.ok) {
      // Surface the status, not the body: an upstream error body can carry the
      // key back in some failure modes, and this reaches a browser.
      return NextResponse.json(
        { error: `The reply service refused the request (${response.status}).` },
        { status: 502 },
      );
    }

    const data = await response.json() as { content?: Array<{ type: string; text?: string }> };
    const suggestion = (data.content || [])
      .filter((block) => block.type === "text")
      .map((block) => block.text || "")
      .join("")
      .trim();

    if (!suggestion) return NextResponse.json({ error: "The reply came back empty." }, { status: 502 });

    return NextResponse.json({
      suggestion,
      /** Shown in the UI, so nobody mistakes a generic draft for a house-voice one. */
      styleSampleSize: style.sampleSize,
      model: MODEL,
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "The reply could not be drafted." },
      { status: 502 },
    );
  }
}
