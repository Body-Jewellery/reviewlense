> Renamed to **Sentilense** on 09 Sep 2026. Entries below predate the rename and keep the name they were written under.

# Prompt history

Every instruction given during the ReviewLens build, in order, verbatim.
Kept so a new session can pick up the thread without re-deriving decisions.
Generated from the same source as `ReviewLens-prompts.docx`.

---

### 1

```text
ReviewLens — Google Business Profile Setup
Public app: https://reviewlens-production-be04.up.railway.app/ Repo: github.com/moose9200/ReviewLens · branch main · code at 5b23b04

Phase 1 — Prerequisites
https://developers.google.com/my-business/content/prereqs

Google account that is owner/manager of the Tish Lyon Business Profile.
Profile verified; five locations already in the app as locked branches.
Phase 2 — Request API access (the gate)
https://support.google.com/business/workflow/16726127

Use-case: internal, first-party — "read/locate reviews of our own business locations." Paste the detailed use-case we wrote.
Approval: days–weeks. Real data won't sync until then (expected).
Phase 3 — OAuth consent + credentials
Cloud Console → OAuth consent screen: External, add your Gmail as test user, scope https://www.googleapis.com/auth/business.manage. Scopes ref: https://developers.google.com/identity/protocols/oauth2/scopes
Credentials → OAuth client ID → Web application.
Redirect URI: https://reviewlens-production-be04.up.railway.app/api/auth/google/callback
(Local only: also http://localhost:3000/api/auth/google/callback.)
Copy Client ID + Client Secret.
Phase 4 — Enable the 3 APIs
Account Management: https://console.cloud.google.com/apis/library/mybusinessaccountmanagement.googleapis.com
Business Information: https://console.cloud.google.com/apis/library/mybusinessbusinessinformation.googleapis.com
My Business API v4 (Reviews) — new Console page is broken, use the old Console: https://console.developers.google.com/apis/api/mybusiness.googleapis.com/overview or gcloud:
gcloud services enable mybusiness.googleapis.com --project=reviewlense
gcloud services enable mybusinessaccountmanagement.googleapis.com --project=reviewlense
gcloud services enable mybusinessbusinessinformation.googleapis.com --project=reviewlense
Reviews endpoint the app calls: https://developers.google.com/my-business/reference/rest/v4/accounts.locations.reviews/list
Phase 5 — Railway variables + volume
Railway project → Variables:

> **Redacted 04 Sep 2026.** This prompt pasted an environment block whose
> admin password was a real, still-current value. That one line is now
> `<redacted>`. Every other line in the block was already a placeholder and
> is unchanged. The password remains in this repository's git history, so
> the redaction stops it travelling into new clones and contexts - it does
> not erase it. Rotating the password is the only thing that does.

GOOGLE_CLIENT_ID=…
GOOGLE_CLIENT_SECRET=…
GOOGLE_REDIRECT_URI=https://reviewlens-production-be04.up.railway.app/api/auth/google/callback
GOOGLE_SESSION_SECRET=   # long random string
ADMIN_EMAIL=hemant@wbj.team
ADMIN_PASSWORD=<redacted - see Railway Variables>
DATA_DIR=/data
GOOGLE_MAPS_API_KEY=     # for Places fallback
PLACE_IDS=               # optional branch Place IDs
Add a volume mounted at /data (survives restarts). OAuth flow ref: https://developers.google.com/identity/protocols/oauth2/web-server

Phase 6 — Connect & Sync
Go to https://reviewlens-production-be04.up.railway.app/ → log in as hemant@wbj.team.
Settings → Google → Connect now → approve.
Settings → Sync now → pulls accounts → 5 locations → all reviews via nextPageToken pagination → saved to /data/workspace.json.
Dashboard shows all reviews, sentiment, topic bars, 60-day insights.

https://console.developers.google.com/apis/api/mybusiness.googleapis.com/overview

dosnt exists so unable to move tell me best way to navigate it without compromising any feature
```

### 2

```text
i dont want demo i want full producttion app asap tell me what shall i do give me detailed to do action item list
```

### 3

```text
switch the consent screen to Internal, unable to do as it says i need somew google workplace and shit how do i do that now
```

### 4

```text
switch the consent screen to Internal, unable to do as it says i need somew google workplace and shit how do i do that now, now i change the google account to admin@tishlyon.com
```

### 5

```text
okay tell me what i need to fix in order to make it working i have access to admin@tishlyon.com can switch the email easily, also i want admin access to hemant@wbj.team as tish is a child company of wbj,
use skills and do a research, goal is to make the project live today, also tell me whether i can bypass google businmess progile api access as its taking long,
```

### 6

```text
no i dont want 5 i want all the reviews and fully fuinctional app
```

### 7

```text
Apify compass/google-maps-reviews-scraper	~$0.40/1k reviews	Apify's own team, best maintained

go with that
```

### 8

```text
give me links and ways to get mentioned details
GOOGLE_SESSION_SECRET, CRON_SECRET, DATA_DIR=/data + volume,
 BRANCH_MAPS_URLS, PLACE_IDS,
```

### 9

```text
you do all the needfuls which needs to be done, dont fucking ask me, once done tell me whats pending, i have already setup apify key and admin and pass in railway
```

### 10

```text
Rotate the admin password. I generated the two secrets above, but not your admin password — you set that one, and I'd be overwriting your choice. That password is burned (in git history and this chat); make sure what's in Railway isn't it.

Set up the daily cron. Railway cron needs the dashboard. Point a cron service at POST /api/sync with header x-cron-secret: 1b131cce…, once daily.

Google case 3-6784000041785 is still the long pole — when it clears, v4 supersedes Apify automatically with no config change.

give me step by step guide to do the same, include links as well
```

### 11

```text
i want the ability to control Daily cron pause/resume also the frequency of days as well, do not put it daily as it might cost me daily, also make sure you only updated the new reviews to save the cost,
actually i want you to do a complete perf analyssis and make sure cost wise we are gurded and using the apify budget efficiently without compromising the throughput
```

### 12

```text
why SYNC_MIN_INTERVAL_HOURS=168?
```

### 13

```text
updated all of these, but the system lacks basic features like logout functionality, reset password, etc

i want you to audit it and make sure such things are fiuxed, use skills like superpower and other which are needed for this task and deploy subagents and get me the efficient system,
```

### 14

```text
give me summrised table cant read this much shit
```

### 15

```text
Continue the audit fix batch. 11 items are done (app-auth.ts, review-classify.ts, README.md, .gitignore).
17 remain, untouched — I verified route.ts and globals.css are unchanged.

Do them in this order, highest risk first:

SECURITY (do first, these are open holes):
- 15: /api/sync requires role === "admin"; same guard on /api/auth/google and its callback
- 19: GET /api/admin/users requires role === "admin" (currently any signed-in user)
- 20: login rate limiting, in-memory, 5 attempts then 15min lockout

MONEY (apify.ts, sync-budget.ts, sync/route.ts):
- 12: maxReviews uses ?? so it's NaN → serialised as null. Use || 50
- 13: canReplace pre-check BEFORE the paid Apify call, not after
- 14: reserve lastRunAt via writeLedger before the spend; re-read ledger after
- 16: persist must merge not replace when errors.length > 0
- 26: Number(x) || default instead of ?? for env gates
- 27: shape-validate sync-usage.json and workspace.json on read

UI (globals.css, dashboard.tsx):
- 17: remove .sidebar-bottom and .studio-list from the 650px display:none list
- 25: real .sentiment-pill.negative / .neutral variants (set colour, not just background)
- 18: reset-password action + admin button (setPassword already exists in app-auth.ts)
- 21: sync button posts ?force=1
- 22: setDataSource(data.source) after sync; drop "real" from the toast
- 23: data.error || data.skipped in the error path
- 24: read ?google= param and toast it
- 28: delete the 5 dead controls

Also remove the duplicated comment block above `const gate = checkGate(...)` in sync/route.ts.

After all 17: run npx tsc --noEmit && npx eslint src scripts && npm run check && npm run build,
then commit and push. Report the table of what landed.
```

### 16

```text
cron secret is already there
```

### 17

```text
give me step by step guide to achive the below, as i cant see volume in anywhere in railway settings, make sure you follow latest documentatin and tell me how to achive the same give me also the linnks to follow in order to set it up
```

### 18

```text
Attach the volume → confirm RAILWAY_VOLUME_MOUNT_PATH=/data appears
Set DATA_DIR=/data and the rest of the variables
Rotate ADMIN_PASSWORD, log in, confirm the old one is dead

these above are done, stuck on 4th, how to do that
```

### 19

```text
i want you to do an audit regarding ux/ui as the signout button is big and looks shit, use design skills and other available skills like /ui-ux-pro-max:ui-styling make sure you must use /ui-ux-pro-max:ui-styling
```

### 20

```text
i want user to be able to set the time windows instead hardcoding 60 days, do a research and follow industry standard elements in the dashboard to improve it, also when i click on positive it must redirect me to all the positive reviews page and so on,,  same goies with What guests talk about, when clicked it must highlight all the relevent ones, also make sure you deploy a very refined solution to identify sentiments very efficiently,
Artish mentiuons is keep going till the bottom of the page which is not ideal for ui/ux point of view, think hardest and audit all the ui/ux related issues to make user experiance very efficent and improve the product,  use skillls and subagents to achive the same
```

### 21

```text
I want you to replace the logo with this attached one as this is the real logo
```

### 22

```text
why all reviews count is wrong in sentiment pulse and what guest talk about,also fix the ui, its not looking good and not even aligned properly reduce the font as well, i want UI to be more clean asthetic and modren  i want time filter in artist mentions tab as well, why dont you fucking using available design skills and making it look very cutting edge eye pleasing dashboard.
analyse all the screenshots i provided and fix every fucking single thing think and research hardest
```

### 23

```text
artist mention dosnt have filter based on time similer to sentiment pulse also need a review counts as well, all reviews still shows wrong numbers as total number of reviews are 479 not just 191, also when clicked on a location make it highlight otherwise user wont know which studio is selected and data is being shown, all review must show all reviews,
```

### 24

```text
also make sure you analyse export file and make sure all the columns and data make sense, if anything  as for example this 4-5 rows dosnt make any sense, analyse the screenshot
```

### 25

```text
also why changin sentiment pulse timeline changing the artist mentions timeline as well do a ponytail audit and fix such issues
```

### 26

```text
in the csv add another column for review link,
for example https://maps.app.goo.gl/K8w9Uwtp4yFXkCMG9
```

### 27

```text
update favicon with the logo i provided for tish
```

### 28

```text
instead trimming the review just use see more and let the user to see full review, also tell me would the system will be able to pull all the reviews instead just 191 when i hit sync now
```

### 29

```text
Apply 4 changes, how do i do that, i have already clicked on redeploy on railway what i'm supposed to do in order to get it done
```

### 30

```text
i just want all the reviews to be added to dashboard once, afterwards only the new one must sync, is the current setup is allowing the same ?
```

### 31

```text
i want max 3 lines of reviews after that user must click on see more current see more is not serving any purpose
```

### 32

```text
mention date alongside the location in artist mentions as well
```

### 33

```text
changing the location is not changing the number of priority reviews fix it
```

### 34

```text
why see more button is appearing there are you dumb or what? if there is no data what this see more button is going to show you dumb ass, also let user to delete What gueest talk about topics as well
```

### 35

```text
add one more visualisation below what guest talk about, which tells Artist name and how many times they got mentioned by different customers in a given period of time, make sure you include time period similer to sentiment pulse ,
```

### 36

```text
i want to move this panel under setting, not the bottom of the page
```

### 37

```text
put a calender for custom date selection, to every kpi wherever there is an option for choosing time period
```

### 38

```text
system users will be in the UK always make sure you maintain the timezone accordingly
```

### 39

```text
add a filter so that i can get a count for 4,3,2,1 start reviews as well
```

### 40

```text
i want counts here as well
```

### 41

```text
i want to see all the +30 artists as well so make sure this section allows me see it maybe use scroller instead listing them all
```

### 42

```text
give me an additional export functionality to just just export Most mentioned artists kpi  which includes just timeframe, artist name and number of time they mentioned
```

### 43

```text
whats the point of having mark for reward button, also for most mentioned artists i want to see how many 5,4,3,2,1 stars they have got, if they havnt got any 2,3,4 start just dont mention it
```

### 44

```text
when i hit sync now, if there are new reviews i want a a notification saying x number of new reviews has been added, also tell me if i sync now and there is no new review would it still cost me money if yes how much
```

### 45

```text
I want you to check the mobile view as artist mentions and sentiment pulse is colliding in mobile use skills and subagents and fix it
```

### 46

```text
still same issue, also put a warning in the red font beside sync that [ every sync cost estimated  ~ [put the figure] $ also fetch the available walltet balance in appify.
```

### 47

```text
in mobile view Artist mentions is not showing scroller as web view and going endless, ij want you to fix this
```

### 48

```text
also make the sync now a bit bigger of put ! after it so that its visibally distinct to the rest of text written?
```

### 49

```text
Good morning, Hemant ✦, make sure you replce ✦ with a happy sun emoji,
```

### 50

```text
are you sure that this data gets updated after sync?
```

### 51

```text
this calender design looks shit, its not eye pleasing and modern ui, fic it
```

### 52

```text
I want you to give me all the user prompt i have given in this project, give me docx just the prompt.
```


---

## Part 2 — APR, the payroll section, and the rename (07–09 Sep 2026)

Prompts 53–58 were given in the separate **APR** project (`C:\Users\HemantWBJ\APR`, repo `moose9200/apr`), the standalone payroll tool that was later folded into this app as the admin-only **Payroll calculation** section (v0.2.0). Prompts 59 onwards were given in the same APR session on 09 Sep 2026 and drove the port, v0.2.1 (members may sync) and v0.3.0 (rename to Sentilense). Verbatim, in order; "(screenshot)" marks a message that carried an image.

### 53

```text
I have got a shopify store where i have two hosted reports mentioned in the links.txt and csv also exists, i want to calculate 1% of net sales from ops  commision file, and 1% of Influencer Discount from Sales by Staff Member - 2026-05-01 - 2026-05-31, this value will be in negative but do not care about it consider its a positive amount only,
so the idea is to have a system which have a dashboard where through shopify it pulls these two reports calculate 1%. amd add the amount in their final wedges,
one additional amount that needs to be added by number of times that perticuler artist is being mentioned, which can be pulled through reviewlense project,
let system user select the timeline and do the calculation accordiglt,

system must perform below function
1. fetch 3 reports and calculate values [ 2 from shopify and 1 from reviewlense] and let user to specify timeframe for all three reports

2, ask to upload the csv for payroll and add those extra bonuses and recalculate the payroll and update the sheet,

, dont assume anything ask if you need any detail/data
```

### 54

```text
Payroll CSV sample — will uploaed later
£ per mention — 5-star only
Shopify token — custom app exists on tish-lyon-studios? give me step by step to achive the same.
ReviewLens login — i can create the login and paste credentials,
Timeframe — one shared range for all 3 
Hosting/users — Railway + password login like ReviewLens.

do a deep research create the detailed architecture specs it get it approved before start implementing
```

### 55 (screenshot: the "Most mentioned artists" panel)

```text
this is the section from the reviewlense needs the data pulling from;
```

### 56 (screenshot: Shopify Dev Dashboard "Create version" form)

```text
is that alright ?
```

### 57 (screenshot: Shopify admin "App development" page)

```text
Store plan tier : Plus
Any app already listed under "Legacy custom apps"?: analyse screenshot
OK to add /api/mentions to ReviewLens and deploy? : yes
Payroll output: append bonus columns (default) or overwrite wages : append bonus create new column for final wadge,
```

### 58

```text
Release (top right). You should see the new version marked Active, replacing auto-payroll-1.
Home → Install app → tish-lyon-studios → Install, even if already installed. Docs: scope updates "aren't applied automatically to the stores your app is installed on". Shopify staff fix = release, then Install app again. You should see the store listed under Installs with the new version.



give me step by step with links
```

### 59

```text
show me the demo
show me the demo
```

### 60 (screenshot: the ReviewLens sidebar)

```text
instead of a new dashboard, can you integrate this APR dashboard as a new section here in the dashboard aboe all review call it Payroll calculation just for admins, in the reviewlense system and release it as a new version,also make sure it leverage all the features availble on review lense like synonyms for name etc,
also tell me going forward where to develop the prject, here on APR or on their reviewlense, do not make any code change just give me plan and spec now
```

### 61

```text
give me summary
```

### 62

```text
Nav position: Top
Delete GET /api/mentions after the port, or keep : do a research follow best practice
Archive or delete the apr repo? archive
Dark mode in v0.2.0 : keep the exact same ui/ux as review lense 

make sure you you release a new version so in case of any issue atlease we have review lense unaffected working fine,

also tell me the mechanism of pulling data from Reviewlense to APR
```

### 63

```text
i have setup api in apr env file, do i need to copy that over somwehere else or shall i set the key in railway itself?
```

### 64

```text
what if i directly set these variables in railway only instead in .env file ?
```

### 65

```text
id or secret which one starts with shpss?
```

### 66

```text
I have updated shopify crtedentials in railway, and deplyoed as well
```

### 67

```text
i want all the user to be able to sync reviews not just the admin
```

### 68

```text
Can you Rename the entire project and relevent files from ReviewLense to Sentilense everywher  and then push it as a new project  on github make sure you migrate everything and its all working, rename it on railway sections where it requires
```

### 69

```text
railway dashboard is open on my tech@wbj.team google browser i want you to tell these below steps with screenshot so that there is no way of messing things up

Project canvas → Settings (top right) → General → name Sentilense.
Service → Settings → service name → sentilense (unverified field location).
Service → Settings → Service Source → Connect Repo → moose9200/Sentilense, branch main. You should see a new deployment start.
Variables → CRON_SECRET = output of wallet get CRON_SECRET (rotated) → Deploy. Until then the new repo's nightly sync gets 401 (no spend); the old repo's keeps working.
Domain: keep reviewlens-production-be04.up.railway.app or add a custom domain under Settings → Networking → Public Networking (+ Custom Domain); generated subdomains can't be edited per the docs I fetched. Tell me the final URL and I update SENTILENSE_URL.
```

### 70 (screenshot: the Railway service Settings page)

```text
do not fucking use theis random browser its already there
```

### 71

```text
can i rename the link as well?
```

### 72

```text
i think its all done, prtoduct says sentilense, one thing i need to understand going forward how would i make the changes in the project and update the project, give me step by step guide
```

### 73

```text
I have opened the sentilense folder in the vs code, can you write me a prompt for claude fable 5.1 so that it would do all the checks before i start building, and do the needful if needed.
```

### 74

```text
Also make sure the new sentilense brings all the project context including prompts i have given to APR as well Review lense
```
