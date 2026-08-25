"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";

type Review = {
  id: number | string;
  studio: string;
  initials: string;
  author: string;
  date: string;
  rating: number;
  text: string;
  artist?: string;
  sentiment: "Positive" | "Neutral" | "Negative";
  topics: string[];
};

const previewReviews: Review[] = [
  { id: "preview-1", studio: "Isha Body Jewellery", initials: "IB", author: "Preview guest", date: "Sample", rating: 5, text: "Maya was incredible. She explained every step and made the piercing feel calm and professional.", sentiment: "Positive", topics: ["Artist mention", "Aftercare"] },
  { id: "preview-2", studio: "Isha Body Jewellery", initials: "IB", author: "Preview guest", date: "Sample", rating: 5, text: "A beautifully clean studio with thoughtful aftercare advice and a lovely jewellery selection.", sentiment: "Positive", topics: ["Hygiene & safety", "Jewellery selection"] },
  { id: "preview-3", studio: "Isha Body Jewellery", initials: "IB", author: "Preview guest", date: "Sample", rating: 3, text: "The result is good, although the appointment started late and the consultation felt rushed.", sentiment: "Neutral", topics: ["Wait time", "Consultation"] },
];

const defaultStudios = [
  { name: "All studios", count: 0, tone: "all" },
  { name: "Tish Lyon", count: 0, tone: "coral" },
];

type Studio = { name: string; count: number; tone: string; business?: string; url?: string; averageRating?: number };

function extractArtistMentions(text: string) {
  const matches = [...text.matchAll(/\b(?:with|by|thanks to|shout[- ]out to|because|as|when)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?|[A-Z]{2,})/g)];
  const openingMatch = text.match(/^([A-Z][a-z]+|[A-Z]{2,})\s+was\s+(?:incredible|amazing|great|lovely|kind)/);
  return [...new Set([...matches.map((match) => match[1]), ...(openingMatch ? [openingMatch[1]] : [])])];
}

function extractArtistMention(text: string) {
  return extractArtistMentions(text).join(", ");
}

function studioNameFromUrl(value: string) {
  const placeMatch = value.match(/\/maps\/place\/([^/@?]+)/i);
  if (!placeMatch) return "New Google location";
  return decodeURIComponent(placeMatch[1]).replace(/\+/g, " ").replace(/%20/g, " ").replace(/[-_]+/g, " ").trim() || "New Google location";
}

const tishLyonLocations: Studio[] = [
  { name: "Oxford Street", count: 0, tone: "coral", business: "Tish Lyon" },
  { name: "Liverpool", count: 0, tone: "blue", business: "Tish Lyon" },
  { name: "Bluewater", count: 0, tone: "green", business: "Tish Lyon" },
  { name: "Trafford", count: 0, tone: "gold", business: "Tish Lyon" },
  { name: "Edinburgh", count: 0, tone: "coral", business: "Tish Lyon" },
];

function Stars({ rating }: { rating: number }) {
  return <span className="stars" aria-label={`${rating} out of 5 stars`}>{"★".repeat(rating)}<span className="muted-stars">{"★".repeat(5 - rating)}</span></span>;
}

export default function Home() {
  const router = useRouter();
  const [activeStudio, setActiveStudio] = useState("All studios");
  const [activeFilter, setActiveFilter] = useState("Priority");
  const [showAdd, setShowAdd] = useState(false);
  const [showConnect, setShowConnect] = useState(false);
  const [showNotice, setShowNotice] = useState(true);
  const [showNotifications, setShowNotifications] = useState(false);
  const [toast, setToast] = useState("");
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [hydrated, setHydrated] = useState(false);
  const [connected, setConnected] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [lastSynced, setLastSynced] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [locationList, setLocationList] = useState<Studio[]>(tishLyonLocations);
  const [topics, setTopics] = useState<string[]>(["Artist experience", "Hygiene & safety", "Aftercare", "Jewellery selection"]);
  const [reviewList, setReviewList] = useState<Review[]>([]);
  const [rewardShortlist, setRewardShortlist] = useState<string[]>([]);
  const [showTopicEditor, setShowTopicEditor] = useState(false);
  const [newTopic, setNewTopic] = useState("");
  const [reviewPage, setReviewPage] = useState(1);
  const reviewsPerPage = 8;

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const savedTheme = window.localStorage.getItem("reviewlens-theme") as "light" | "dark" | null;
      const savedLocations = window.localStorage.getItem("reviewlens-location-list-v3");
      const savedTopics = window.localStorage.getItem("reviewlens-topics");
      const savedReviews = window.localStorage.getItem("reviewlens-review-list");
      const savedSyncTime = window.localStorage.getItem("reviewlens-last-synced");
      const savedRewards = window.localStorage.getItem("reviewlens-reward-shortlist");
      if (savedTheme) setTheme(savedTheme);
      if (savedLocations) setLocationList(JSON.parse(savedLocations));
      if (savedTopics) setTopics(JSON.parse(savedTopics));
      if (savedReviews) setReviewList(JSON.parse(savedReviews));
      if (savedSyncTime) setLastSynced(savedSyncTime);
      if (savedRewards) setRewardShortlist(JSON.parse(savedRewards));
      setHydrated(true);
      fetch("/api/auth/google/status").then((response) => response.json()).then((data: { connected?: boolean }) => setConnected(Boolean(data.connected))).catch(() => setConnected(false));
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    document.documentElement.dataset.theme = theme;
    window.localStorage.setItem("reviewlens-theme", theme);
  }, [hydrated, theme]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(""), 3200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const visibleReviews = useMemo(() => reviewList.filter((review) => {
    const studioMatch = activeStudio === "All studios" || review.studio === activeStudio;
    const filterMatch = activeFilter === "All reviews" || (activeFilter === "Priority" ? review.rating === 5 && extractArtistMentions(review.text).length > 0 : review.sentiment === activeFilter);
    return studioMatch && filterMatch;
  }), [activeFilter, activeStudio, reviewList]);
  const displayReviews = connected ? visibleReviews : previewReviews.filter((review) => {
    const studioMatch = activeStudio === "All studios" || review.studio === activeStudio;
    return studioMatch && (activeFilter === "All reviews" || (activeFilter === "Priority" ? review.rating === 5 && extractArtistMentions(review.text).length > 0 : review.sentiment === activeFilter));
  });
  const liveMode = connected || Boolean(lastSynced);
  const dataReviews = liveMode ? reviewList : previewReviews;
  const artistMentionReviews = dataReviews.filter((review) => {
    const studioMatch = activeStudio === "All studios" || review.studio === activeStudio;
    return studioMatch && review.rating === 5 && extractArtistMentions(review.text).length > 0;
  });
  const reviewSource = liveMode ? visibleReviews : displayReviews;
  const totalReviewPages = Math.max(1, Math.ceil(reviewSource.length / reviewsPerPage));
  const pagedReviews = reviewSource.slice((reviewPage - 1) * reviewsPerPage, reviewPage * reviewsPerPage);

  function removeLocation(locationName: string) {
    const nextLocations = locationList.filter((location) => location.name !== locationName);
    const nextReviews = reviewList.filter((review) => review.studio !== locationName);
    setLocationList(nextLocations);
    setReviewList(nextReviews);
    window.localStorage.setItem("reviewlens-location-list-v3", JSON.stringify(nextLocations));
    window.localStorage.setItem("reviewlens-review-list", JSON.stringify(nextReviews));
    setActiveStudio("All studios");
    setToast(`${locationName} removed.`);
  }

  function addLocation() {
    if (!url.includes("google.com/maps")) {
      setToast("Paste a valid Google Maps business profile URL.");
      return;
    }
    const name = studioNameFromUrl(url);
    if (locationList.some((location) => location.name.toLowerCase() === name.toLowerCase())) {
      setToast("That Google location is already being monitored.");
      return;
    }
    const newLocation = { name, count: 0, tone: "coral", business: "Tish Lyon", url };
    const nextLocations = [...locationList, newLocation];
    setLocationList(nextLocations);
    window.localStorage.setItem("reviewlens-location-list-v3", JSON.stringify(nextLocations));
    setActiveStudio(name);
    setUrl("");
    setShowAdd(false);
    setToast(connected ? "Location added. It will be included in the next review sync." : "Location added. Connect Google to begin syncing reviews.");
  }

  function changeFilter(filter: string) {
    setActiveFilter(filter);
    setReviewPage(1);
  }

  function addTopic() {
    const topic = newTopic.trim();
    if (!topic) return;
    if (topics.some((item) => item.toLowerCase() === topic.toLowerCase())) {
      setToast("That sentiment topic already exists.");
      return;
    }
    const nextTopics = [...topics, topic];
    setTopics(nextTopics);
    window.localStorage.setItem("reviewlens-topics", JSON.stringify(nextTopics));
    setNewTopic("");
    setShowTopicEditor(false);
    setToast(`${topic} added to sentiment topics.`);
  }

  function exportCsv() {
    const rows = [
      ["record_type", "location", "customer", "date", "rating", "sentiment", "artist_name", "artist_mentioned", "reward_candidate", "topics", "review_text", "google_maps_url"],
      ...locationList.map((location) => ["location", location.name, "", "", "", "", "", "", "", "", "", location.url || ""]),
      ...reviewList.map((review) => {
        const artists = extractArtistMentions(review.text);
        return ["review", review.studio, review.author, review.date, String(review.rating), review.sentiment, artists.join("; "), artists.length ? "Yes" : "No", artists.some((artist) => rewardShortlist.includes(`${review.id}-${artist}`)) ? "Yes" : "No", review.topics.join("; "), review.text, ""];
      }),
      ...reviewList.filter((review) => review.rating === 5 && extractArtistMentions(review.text).length).flatMap((review) => extractArtistMentions(review.text).map((artist) => ["artist_mention", review.studio, review.author, review.date, String(review.rating), review.sentiment, artist, "Yes", rewardShortlist.includes(`${review.id}-${artist}`) ? "Yes" : "No", review.topics.join("; "), review.text, ""])),
    ];
    const csv = rows.map((row) => row.map((cell) => `"${cell.replaceAll('"', '""')}"`).join(",")).join("\n");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    link.download = `reviewlens-export-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    URL.revokeObjectURL(link.href);
    setToast("CSV export downloaded.");
  }

  function toggleReward(key: string, artist: string, author: string) {
    const saved = rewardShortlist.includes(key);
    const nextShortlist = saved ? rewardShortlist.filter((item) => item !== key) : [...rewardShortlist, key];
    setRewardShortlist(nextShortlist);
    window.localStorage.setItem("reviewlens-reward-shortlist", JSON.stringify(nextShortlist));
    setToast(saved ? `${artist} removed from reward shortlist.` : `${artist} reward candidate saved from ${author}'s review.`);
  }

  function connectGoogle() {
    router.push("/api/auth/google");
  }

  async function syncReviews() {
    setSyncing(true);
    try {
      const response = await fetch("/api/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ locations: locationList }),
      });
      const data = await response.json() as { reviews?: Review[]; locations?: Studio[]; syncedAt?: string; error?: string };
      if (!response.ok) throw new Error(data.error || "Google sync failed.");
      const nextReviews = data.reviews || [];
      const syncedAt = data.syncedAt || new Date().toISOString();
      setReviewList(nextReviews);
      if (data.locations?.length) {
        const syncedLocations = data.locations.map((location) => ({ ...location, count: location.count || nextReviews.filter((review) => review.studio === location.name).length }));
        setLocationList(syncedLocations);
        window.localStorage.setItem("reviewlens-location-list-v3", JSON.stringify(syncedLocations));
      }
      setLastSynced(syncedAt);
      window.localStorage.setItem("reviewlens-review-list", JSON.stringify(nextReviews));
      window.localStorage.setItem("reviewlens-last-synced", syncedAt);
      setToast(`${nextReviews.length} real review${nextReviews.length === 1 ? "" : "s"} synced.`);
    } catch (error) {
      setToast(error instanceof Error ? error.message : "Google sync failed.");
    } finally {
      setSyncing(false);
    }
  }

  return (
    <div className={`app-shell ${theme === "dark" ? "dark-mode" : ""}`}>
      <aside className="sidebar">
        <div className="brand"><span className="brand-mark">R</span><span>ReviewLens</span></div>
        <div className="sidebar-label">Workspace</div>
        <nav>
          <button className="nav-item active" onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}><span className="nav-icon">◉</span>Overview</button>
          <button className="nav-item" onClick={() => { setActiveFilter("All reviews"); document.querySelector(".feed-section")?.scrollIntoView({ behavior: "smooth" }); }}><span className="nav-icon">▤</span>All reviews</button>
          <button className="nav-item" onClick={() => document.querySelector(".insights")?.scrollIntoView({ behavior: "smooth" })}><span className="nav-icon">⌁</span>Insights</button>
        </nav>
        <div className="business-context"><b>Tish Lyon</b><span>Managed business</span></div><div className="sidebar-label studio-label">Locations <span>{locationList.length}</span></div>
        <div className="studio-list">
          {[defaultStudios[0], ...locationList].map((studio) => <div className={`studio-row ${activeStudio === studio.name ? "selected" : ""}`} key={studio.name}><button onClick={() => { setActiveStudio(studio.name); setReviewPage(1); }} className="studio-item"><span className={`studio-dot ${studio.tone}`} />{studio.name}<b>{studio.name === "All studios" ? locationList.reduce((total, location) => total + location.count, 0) : studio.count}</b></button>{studio.name !== "All studios" && <button className="remove-studio" title={`Remove ${studio.name}`} onClick={() => removeLocation(studio.name)}>×</button>}</div>)}
        </div>
        <div className="sidebar-bottom"><button className="api-status" onClick={() => setShowConnect(true)}><span className={connected ? "connected-dot" : ""} /> Google connection <strong className={connected ? "connected-text" : ""}>{connected ? "Connected" : "Pending"}</strong></button><button className="settings" onClick={() => setTheme(theme === "light" ? "dark" : "light")}>{theme === "light" ? "☾ Dark mode" : "☀ Light mode"}</button><div className="profile"><span className="avatar">HW</span><span><b>Hemant</b><small>Owner</small></span><span className="dots">...</span></div></div>
      </aside>

      <main className="main-content">
        <header className="topbar"><div><p className="eyebrow">MONDAY, 24 AUGUST 2026</p><h1>Good morning, Hemant <span>✦</span></h1></div><div className="top-actions"><div className="notification-wrap"><button className="icon-button" title="Notifications" onClick={() => setShowNotifications(!showNotifications)}>◌<i /></button>{showNotifications && <div className="notification-popover"><b>No new notifications</b><span>Everything is caught up.</span></div>}</div><button className="secondary-button" onClick={exportCsv}>↓ Export CSV</button><button className="primary-button" onClick={() => setShowAdd(true)}><span>+</span> Add location</button></div></header>

        {showNotice && !liveMode && <section className="notice"><span className="notice-icon">i</span><div><b>Preview mode: sample reviews are shown</b><p>Connect the Google account that manages Tish Lyon to load all five branch locations and their reviews.</p></div><button className="notice-action" onClick={() => setShowConnect(true)}>Connect Google <span>→</span></button><button className="close-notice" onClick={() => setShowNotice(false)}>×</button></section>}

        {showAdd && <section className="add-panel"><div><b>Add a Google location</b><p>Paste a Google Maps business profile link. ReviewLens extracts the business name automatically.</p></div><input value={url} onChange={(event) => setUrl(event.target.value)} onKeyDown={(event) => event.key === "Enter" && addLocation()} placeholder="https://www.google.com/maps/place/..." /><button className="primary-button" onClick={addLocation}>Add location</button><button className="close-notice" onClick={() => setShowAdd(false)}>×</button></section>}

        {showConnect && <div className="modal-backdrop" role="dialog" aria-modal="true"><div className="connect-modal"><button className="modal-close" onClick={() => setShowConnect(false)}>×</button><div className="google-mark">G</div><h2>Connect Google Business Profile</h2><p>Sign in with the Google account that manages your verified studio locations. ReviewLens will request read-only Business Profile access.</p><div className="permission-list"><span>✓ Read verified locations</span><span>✓ Read location reviews</span><span>✓ Keep your workspace private</span></div><button className="google-button" onClick={connectGoogle}>Continue with Google <span>→</span></button><button className="cancel-button" onClick={() => setShowConnect(false)}>Cancel</button></div></div>}

        <section className="metrics"><div className="metric-card"><span className="metric-label">Reviews monitored</span><strong>{dataReviews.length}</strong><small className="neutral-stat">{liveMode ? (reviewList.length ? "From synced public reviews" : "No reviews returned") : "Preview data"}</small><div className="sparkline coral-line" /></div><div className="metric-card"><span className="metric-label">5-star mentions</span><strong>{dataReviews.filter((review) => review.rating === 5 && extractArtistMention(review.text)).length}</strong><small className="neutral-stat">{liveMode ? "Extracted from reviews" : "Preview data"}</small><div className="sparkline gold-line" /></div><div className="metric-card"><span className="metric-label">Avg. rating</span><strong>{dataReviews.length ? (dataReviews.reduce((sum, review) => sum + review.rating, 0) / dataReviews.length).toFixed(1) : "—"} <small>{dataReviews.length ? "/ 5" : ""}</small></strong><small className="neutral-stat">{liveMode ? "Across synced reviews" : "Preview data"}</small><div className="sparkline green-line" /></div><div className="metric-card"><span className="metric-label">Positive sentiment</span><strong>{dataReviews.length ? `${Math.round(dataReviews.filter((review) => review.sentiment === "Positive").length / dataReviews.length * 100)}%` : "—"}</strong><small className="neutral-stat">{liveMode ? "Across synced reviews" : "Preview data"}</small><div className="sparkline blue-line" /></div></section>

        <section className="content-grid"><div className="feed-section"><div className="section-heading"><div><h2>{liveMode ? "Priority reviews" : "Review preview"}</h2><p>{liveMode ? `${reviewSource.length} reviews in this view` : "Sample data shown until public sync"}</p></div><button className="text-button" onClick={() => { changeFilter("All reviews"); setToast("Showing all available reviews."); }}>View all <span>→</span></button></div><div className="filter-row">{["Priority", "All reviews", "Positive", "Neutral", "Negative"].map((filter) => <button key={filter} className={activeFilter === filter ? "filter active" : "filter"} onClick={() => changeFilter(filter)}>{filter}{filter === "Priority" && <span className="filter-count">{dataReviews.filter((review) => review.rating === 5 && extractArtistMentions(review.text).length > 0).length}</span>}</button>)}</div><div className="review-list">{pagedReviews.length ? pagedReviews.map((review) => { const artists = extractArtistMentions(review.text); const artist = artists.join(", "); return <article className={`review-card ${artists.length ? "highlighted" : ""}`} key={review.id}><div className="review-top"><div className="studio-avatar">{review.initials}</div><div className="review-author"><b>{review.author}</b><span>{review.studio} <i>·</i> {review.date}</span></div><Stars rating={review.rating} /><span className="sentiment-pill">{review.sentiment}</span></div><p className="review-text">{review.text}</p><div className="review-bottom"><div className="topic-list">{review.topics.map((topic) => <span className={topic === "Artist mention" ? "artist-tag" : "topic"} key={topic}>{topic === "Artist mention" && <span className="mini-spark">✦</span>}{topic}{topic === "Artist mention" && artist && <small> · {artist}</small>}</span>)}</div><button className="review-menu" onClick={() => setToast(`Review by ${review.author} selected.`)}>...</button></div></article>; }) : <div className="empty-state">{liveMode ? "No reviews returned for these locations." : "No reviews match this filter."}</div>}</div><div className="pagination"><span>Showing {reviewSource.length ? (reviewPage - 1) * reviewsPerPage + 1 : 0}–{Math.min(reviewPage * reviewsPerPage, reviewSource.length)} of {reviewSource.length}</span><div><button disabled={reviewPage === 1} onClick={() => setReviewPage((page) => Math.max(1, page - 1))}>←</button><b>Page {reviewPage} of {totalReviewPages}</b><button disabled={reviewPage === totalReviewPages} onClick={() => setReviewPage((page) => Math.min(totalReviewPages, page + 1))}>→</button></div></div></div><section className="artist-column"><div className="section-heading"><div><h2>Artist mentions</h2><p>Reward shortlist · one event per customer review</p></div><span className="mention-total">{artistMentionReviews.length}</span></div><div className="artist-list">{artistMentionReviews.length ? artistMentionReviews.flatMap((review) => extractArtistMentions(review.text).map((artist) => { const rewardKey = `${review.id}-${artist}`; const saved = rewardShortlist.includes(rewardKey); return <article className={`artist-card ${saved ? "saved" : ""}`} key={`artist-${rewardKey}`}><div className="artist-card-top"><span className="artist-badge">✦</span><div><b>{artist}</b><small>{review.studio}</small></div><Stars rating={review.rating} /></div><p>“{review.author}” mentioned this piercing artist.</p><button onClick={() => toggleReward(rewardKey, artist, review.author)}>{saved ? "✓ On reward shortlist" : "Mark for reward"} <span>→</span></button></article>; })) : <div className="empty-state">No 5-star artist mentions yet.</div>}</div></section>

          <aside className="insights"><div className="section-heading"><div><h2>Sentiment pulse</h2><p>Across all locations · last 30 days</p></div><button className="more-button" onClick={() => setToast("Sentiment export is ready for the next release.")}>...</button></div><div className="sentiment-chart"><div className="donut"><div><strong>—</strong><span>awaiting data</span></div></div><div className="legend"><span><i className="legend-dot positive" />Positive <b>0</b></span><span><i className="legend-dot neutral" />Neutral <b>0</b></span><span><i className="legend-dot negative" />Negative <b>0</b></span></div></div><div className="topic-heading"><h3>What guests talk about</h3><button className="topic-add" onClick={() => setShowTopicEditor(!showTopicEditor)}>+ Add topic</button></div>{showTopicEditor && <div className="topic-editor"><input value={newTopic} onChange={(event) => setNewTopic(event.target.value)} onKeyDown={(event) => event.key === "Enter" && addTopic()} placeholder="e.g. Staff friendliness" /><button onClick={addTopic}>Add</button></div>}<div className="topic-bars">{topics.map((topic) => <div key={topic}><span>{topic}</span><b>—</b><i><em style={{ width: "0%" }} /></i></div>)}</div><button className="insight-link" onClick={() => setToast("Insights will populate after reviews are synced.")}>Explore full insights <span>→</span></button></aside></section>
        <footer>Last synced <b>{syncing ? "Syncing now..." : lastSynced ? new Date(lastSynced).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "Never"}</b><span>·</span><button onClick={syncReviews}>{syncing ? "Please wait" : "Sync now"}</button></footer>
        {toast && <div className="toast" role="status">{toast}</div>}
      </main>
    </div>
  );
}
