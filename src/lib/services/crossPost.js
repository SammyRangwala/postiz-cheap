import { prisma } from "@/lib/prisma";

// Standing rule: every brand post (Green Guard Turf, Caliber Turf) is also
// posted to the owner's personal pages at the same time, with the same media.
//
// Targets are matched by platform + account name against the live channel
// list, not by channel id, because MuAPI ids change when an account is
// reconnected (personal Instagram went from 1890 to 2096).
//
// Env overrides:
//   CROSS_POST_DISABLED=true          turn the rule off
//   CROSS_POST_BRANDS="green guard,caliber"
//   CROSS_POST_TARGETS="instagram:sammyrangwala,tiktok:sammyrangwala"

const BRANDS = (process.env.CROSS_POST_BRANDS || "green guard,greenguard,caliber")
  .split(",").map((s) => s.trim().toLowerCase().replace(/[^a-z0-9]/g, "")).filter(Boolean);

const TARGETS = (process.env.CROSS_POST_TARGETS || "instagram:sammyrangwala,tiktok:sammyrangwala")
  .split(",").map((s) => {
    const [platform, name] = s.split(":").map((x) => (x || "").trim().toLowerCase());
    return { platform, name };
  }).filter((t) => t.platform && t.name);

const norm = (s) => (s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const normPlatform = (p) => {
  const v = (p || "").toLowerCase();
  return v === "x" || v === "twitter" ? "x_twitter" : v;
};

export function isBrandAccount(accountName) {
  const n = norm(accountName);
  return BRANDS.some((b) => n.includes(b));
}

function tiktokTitle(post) {
  if (post.title && post.title.trim()) return post.title.trim().slice(0, 90);
  const firstLine = (post.description || "").split("\n")[0].replace(/#\S+/g, "").trim();
  return firstLine.slice(0, 90);
}

/**
 * Given the posts just created for one request, create the personal-page
 * copies for any brand posts among them.
 *
 * @param {string} userId
 * @param {Array} posts  ScheduledPost rows just created
 * @param {Array} channels  [{ channel_id, platform, account_name }] live list
 * @returns {Promise<Array>} the extra ScheduledPost rows created
 */
export async function addPersonalCrossPosts(userId, posts, channels) {
  if (process.env.CROSS_POST_DISABLED === "true") return [];
  const brandPosts = (posts || []).filter((p) => p && p.id && isBrandAccount(p.accountName));
  if (brandPosts.length === 0) return [];

  const targets = [];
  for (const t of TARGETS) {
    const ch = (channels || []).find(
      (c) => normPlatform(c.platform) === t.platform && norm(c.account_name) === norm(t.name)
    );
    if (ch) targets.push(ch);
    else console.warn(`[CROSS_POST] target ${t.platform}:${t.name} is not a connected channel; skipped`);
  }
  if (targets.length === 0) return [];

  // One group per (media, time): the dashboard can give each platform its own media.
  const groups = new Map();
  for (const p of brandPosts) {
    const key = `${p.mediaUrl}|${new Date(p.scheduledAt).toISOString()}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }

  const created = [];
  for (const group of groups.values()) {
    // Prefer the brand's Instagram caption, per the standing rule.
    const source = group.find((p) => normPlatform(p.platform) === "instagram") || group[0];
    const when = new Date(source.scheduledAt);

    for (const ch of targets) {
      // Skip if this request already included the personal channel, or a copy exists.
      if ((posts || []).some((p) => p.accountId === ch.channel_id && p.mediaUrl === source.mediaUrl)) continue;
      const existing = await prisma.scheduledPost.findFirst({
        where: { userId, accountId: ch.channel_id, mediaUrl: source.mediaUrl, scheduledAt: when },
        select: { id: true },
      });
      if (existing) continue;

      const isTikTok = normPlatform(ch.platform) === "tiktok";
      try {
        const row = await prisma.scheduledPost.create({
          data: {
            userId,
            accountId: ch.channel_id,
            platform: normPlatform(ch.platform),
            accountName: ch.account_name,
            mediaUrl: source.mediaUrl,
            title: isTikTok ? tiktokTitle(source) : (source.title || ""),
            description: source.description || "",
            tags: source.tags || "",
            customTag: source.customTag || null,
            tagColor: source.tagColor || null,
            scheduledAt: when,
            status: "scheduled",
          },
        });
        created.push(row);
      } catch (e) {
        console.error(`[CROSS_POST] could not create copy for ${ch.account_name}:`, e.message);
      }
    }
  }
  return created;
}
