const express = require('express');
const crypto = require('crypto');
const pool = require('../db');
const authenticate = require('../middleware/authenticate');
const { getIstTodayString } = require('../utils/istDate');
const { sendTripInviteEmail } = require('../utils/splitMailer');

const router = express.Router();
const rewardsRouter = express.Router();

const ALLOWED_VERIFIED_SOURCES = new Set([
  'receipt_photo',
  'upi_sms',
  'bank_statement',
  'manual',
]);

const TRIP_REWARD_MONTHLY_CAPS = {
  free: 100,
  silver: 250,
  gold: 500,
  elite: 1000,
};

function normalizePlanTier(rawPlan) {
  const s = String(rawPlan || 'free').trim().toLowerCase();
  if (s.includes('elite')) return 'elite';
  if (s.includes('gold')) return 'gold';
  if (s.includes('silver')) return 'silver';
  return 'free';
}

function getMonthlyCapForPlan(planTier) {
  return TRIP_REWARD_MONTHLY_CAPS[normalizePlanTier(planTier)] || TRIP_REWARD_MONTHLY_CAPS.free;
}

function normalizePhoneDigits(rawPhone) {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length > 10) return digits.slice(-10);
  return digits;
}

function formatWhatsAppPhone(rawPhone) {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10) return `91${digits}`;
  return digits.length >= 10 ? digits : '';
}

function maskEmail(email) {
  const raw = String(email || '').trim();
  const atIndex = raw.indexOf('@');
  if (atIndex <= 0) return raw;
  const local = raw.slice(0, atIndex);
  const domain = raw.slice(atIndex);
  const prefix = local.slice(0, Math.min(2, local.length));
  return `${prefix}•••${domain}`;
}

function maskPhone(phone) {
  const raw = String(phone || '').trim();
  if (!raw) return '';
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 6) return '••••';
  return `${digits.slice(0, 2)}••••${digits.slice(-4)}`;
}

function createConfirmToken() {
  return crypto.randomBytes(24).toString('hex');
}

function getPublicConfirmUrl(req, groupId, confirmToken) {
  if (!confirmToken) return '';
  const host = req?.get?.('host');
  const baseUrl = host
    ? `${req.protocol || 'https'}://${host}`
    : (process.env.API_PUBLIC_URL || process.env.CLIENT_URL || 'https://www.stsfintech.in').replace(/\/+$/, '');
  return `${baseUrl}/api/splits/${groupId}/confirm-member?token=${encodeURIComponent(confirmToken)}`;
}

function buildWhatsAppInviteData({
  req,
  groupId,
  tripTitle,
  organizerName,
  friendName,
  friendPhone,
  otherFriends = [],
  confirmToken,
}) {
  const confirmUrl = getPublicConfirmUrl(req, groupId, confirmToken);
  const othersText =
    Array.isArray(otherFriends) && otherFriends.length > 0
      ? otherFriends.join(', ')
      : 'the crew';
  const message = `Hey ${friendName}! You're finally going on ${tripTitle} with ${organizerName} and ${othersText}! Confirm & track shared expenses on STS FINTECH: ${confirmUrl}`;
  const waPhone = formatWhatsAppPhone(friendPhone);
  const whatsappInviteUrl = waPhone
    ? `https://wa.me/${waPhone}?text=${encodeURIComponent(message)}`
    : `https://wa.me/?text=${encodeURIComponent(message)}`;

  return {
    confirmUrl,
    whatsappMessage: message,
    whatsappInviteUrl,
  };
}

function countDistinctConfirmedFriends(members = [], ownerId = null, ownerEmail = '', ownerPhone = '') {
  const normOwnerEmail = String(ownerEmail || '').trim().toLowerCase();
  const normOwnerPhone = normalizePhoneDigits(ownerPhone);
  const seenEmails = new Set();
  const seenPhones = new Set();
  const seenFallbackIds = new Set();
  let count = 0;

  for (const m of members) {
    if (!m) continue;
    if (m.role === 'owner' || m.is_self === true || m.isSelf === true) continue;
    if (ownerId && m.user_id && Number(m.user_id) === Number(ownerId)) continue;
    if (!m.confirmed) continue;

    const mEmail = String(m.email || '').trim().toLowerCase();
    const mPhone = normalizePhoneDigits(m.phone);

    if (mEmail && normOwnerEmail && mEmail === normOwnerEmail) continue;
    if (mPhone && normOwnerPhone && mPhone === normOwnerPhone) continue;

    if (mEmail && seenEmails.has(mEmail)) continue;
    if (mPhone && seenPhones.has(mPhone)) continue;
    if (!mEmail && !mPhone) {
      const fid = `id:${m.id}`;
      if (seenFallbackIds.has(fid)) continue;
      seenFallbackIds.add(fid);
    }

    if (mEmail) seenEmails.add(mEmail);
    if (mPhone) seenPhones.add(mPhone);
    count += 1;
  }

  return count;
}

function isValidIsoDate(val) {
  return typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val.trim());
}

/**
 * Helper: Verify that the authenticated user has access to the specified split group.
 * User must be either the owner of the group OR an accepted member / co-organizer.
 */
async function verifyGroupAccess(groupId, userId, userEmail) {
  const parsedGroupId = parseInt(groupId, 10);
  if (isNaN(parsedGroupId) || parsedGroupId <= 0) return null;

  const query = `
    SELECT g.id, g.title, g.location, g.currency, g.description, g.owner_id,
           g.trip_start_date, g.trip_end_date, g.created_at, g.updated_at,
           gm.id AS member_id, gm.role AS member_role, gm.status AS member_status, gm.name AS member_name,
           u.name AS owner_name, u.email AS owner_email
    FROM split_groups g
    LEFT JOIN users u ON u.id = g.owner_id
    LEFT JOIN split_group_members gm
      ON gm.group_id = g.id
     AND (gm.user_id = $2 OR (gm.email IS NOT NULL AND LOWER(gm.email) = LOWER($3)))
    WHERE g.id = $1
    LIMIT 1;
  `;

  const result = await pool.query(query, [parsedGroupId, userId, userEmail || '']);
  if (result.rows.length === 0) return null;

  const row = result.rows[0];
  const isOwner = row.owner_id === userId;
  const isCoOrganizer = row.member_role === 'co_organizer';
  const isAcceptedMember = Boolean(row.member_id && row.member_status === 'accepted');

  if (!isOwner && !isAcceptedMember) {
    return null;
  }

  return {
    group: row,
    isOwner,
    isCoOrganizer,
    canManageGroup: isOwner || isCoOrganizer,
    currentMemberId: row.member_id,
    currentMemberName: row.member_name,
  };
}

/**
 * Helper: Build full detailed group payload (used by GET /:groupId, create, and merge)
 */
async function loadGroupDetailPayload(clientOrPool, groupRow, currentUserId, req, includeInviteLinks = false) {
  const groupId = groupRow.id;

  const ownerRowRes = await clientOrPool.query(
    'SELECT id, name, email FROM users WHERE id = $1 LIMIT 1',
    [groupRow.owner_id]
  );
  const ownerUser = ownerRowRes.rows[0] || {};
  const organizerName = groupRow.owner_name || ownerUser.name || 'Organizer';

  const membersResult = await clientOrPool.query(
    `SELECT id, user_id, name, email, phone, role, status, confirmed, confirmed_at, confirm_token,
            (user_id = $2) AS is_self, created_at
     FROM split_group_members
     WHERE group_id = $1
     ORDER BY (role = 'owner') DESC, (role = 'co_organizer') DESC, created_at ASC`,
    [groupId, currentUserId]
  );

  const expensesResult = await clientOrPool.query(
    `SELECT e.id, e.title, e.amount, e.paid_by_member_id, e.paid_by_name, e.expense_date,
            e.created_at, e.created_by_user_id, e.receipt_image_url, e.receipt_hash,
            e.verified_source, e.merchant_name
     FROM split_expenses e
     WHERE e.group_id = $1
     ORDER BY e.expense_date DESC, e.created_at DESC`,
    [groupId]
  );

  const settlementsResult = await clientOrPool.query(
    `SELECT s.id, s.from_name, s.to_name, s.amount, s.debt_key, s.notes, s.settled_at
     FROM split_settlements s
     WHERE s.group_id = $1
     ORDER BY s.settled_at DESC`,
    [groupId]
  );

  const rawMembers = membersResult.rows;
  const isOwnerOrCo =
    groupRow.owner_id === currentUserId ||
    rawMembers.some((m) => m.user_id === currentUserId && m.role === 'co_organizer');

  const ownerMember = rawMembers.find((m) => m.role === 'owner');
  const confirmedFriendsCount = countDistinctConfirmedFriends(
    rawMembers,
    groupRow.owner_id,
    ownerUser.email || ownerMember?.email || '',
    ownerMember?.phone || ''
  );

  const members = rawMembers.map((m) => {
    const otherFriends = rawMembers
      .filter((other) => other.id !== m.id && other.role !== 'owner')
      .map((other) => other.name);

    const invitePayload =
      (includeInviteLinks || isOwnerOrCo) && m.confirm_token
        ? buildWhatsAppInviteData({
            req,
            groupId,
            tripTitle: groupRow.title,
            organizerName,
            friendName: m.name,
            friendPhone: m.phone,
            otherFriends,
            confirmToken: m.confirm_token,
          })
        : null;

    const canViewPrivateContact = isOwnerOrCo || Boolean(m.is_self);

    return {
      id: m.id,
      name: m.name,
      email: canViewPrivateContact ? m.email : maskEmail(m.email),
      maskedEmail: maskEmail(m.email),
      phone: canViewPrivateContact ? (m.phone || '') : maskPhone(m.phone),
      maskedPhone: maskPhone(m.phone),
      role: m.role,
      status: m.status,
      confirmed: Boolean(m.confirmed),
      confirmedAt: m.confirmed_at || null,
      isSelf: Boolean(m.is_self),
      userId: m.user_id,
      ...(invitePayload
        ? {
            confirmUrl: invitePayload.confirmUrl,
            whatsappMessage: invitePayload.whatsappMessage,
            whatsappInviteUrl: invitePayload.whatsappInviteUrl,
          }
        : {}),
    };
  });

  const memberNames = members.map((m) => m.name);

  let verifiedOutlay = 0;
  let manualOutlay = 0;

  const expenses = expensesResult.rows.map((e) => {
    const amt = parseFloat(e.amount) || 0;
    const vSource = e.verified_source || 'manual';
    if (vSource !== 'manual') {
      verifiedOutlay += amt;
    } else {
      manualOutlay += amt;
    }

    return {
      id: e.id,
      title: e.title,
      amount: amt,
      paidBy: e.paid_by_name,
      paidByMemberId: e.paid_by_member_id,
      date: e.expense_date,
      createdAt: e.created_at,
      createdByUserId: e.created_by_user_id,
      receiptImageUrl: e.receipt_image_url || null,
      receiptHash: e.receipt_hash || null,
      verifiedSource: vSource,
      merchantName: e.merchant_name || null,
      splitWith: memberNames,
    };
  });

  const settlements = settlementsResult.rows.map((s) => ({
    id: s.id,
    from: s.from_name,
    to: s.to_name,
    amount: parseFloat(s.amount),
    debtKey: s.debt_key,
    settledAt: s.settled_at,
    notes: s.notes,
  }));

  const settledDebtIds = Array.from(new Set(settlements.map((s) => s.debtKey).filter(Boolean)));

  return {
    id: groupRow.id,
    title: groupRow.title,
    location: groupRow.location,
    currency: groupRow.currency,
    description: groupRow.description,
    ownerId: groupRow.owner_id,
    ownerName: organizerName,
    isOwner: groupRow.owner_id === currentUserId,
    isCoOrganizer: rawMembers.some((m) => m.user_id === currentUserId && m.role === 'co_organizer'),
    tripStartDate: groupRow.trip_start_date || null,
    tripEndDate: groupRow.trip_end_date || null,
    createdAt: groupRow.created_at,
    updatedAt: groupRow.updated_at,
    confirmedFriendsCount,
    rule1Passed: confirmedFriendsCount >= 2,
    verifiedOutlay: Math.round(verifiedOutlay * 100) / 100,
    manualOutlay: Math.round(manualOutlay * 100) / 100,
    participants: members,
    expenses,
    settlements,
    settledDebtIds,
  };
}

/**
 * Helper: Check if all split balances in a group are settled (debt balances ~0 after settlements)
 */
async function areAllGroupBalancesSettled(client, groupId) {
  const [membersRes, expensesRes, sharesRes, settlementsRes] = await Promise.all([
    client.query('SELECT id, name FROM split_group_members WHERE group_id = $1', [groupId]),
    client.query('SELECT id, amount, paid_by_member_id, paid_by_name FROM split_expenses WHERE group_id = $1', [groupId]),
    client.query(
      `SELECT ses.expense_id, ses.member_id, ses.share_amount
       FROM split_expense_shares ses
       JOIN split_expenses se ON se.id = ses.expense_id
       WHERE se.group_id = $1`,
      [groupId]
    ),
    client.query(
      'SELECT from_member_id, from_name, to_member_id, to_name, amount FROM split_settlements WHERE group_id = $1',
      [groupId]
    ),
  ]);

  if (expensesRes.rows.length === 0) return false;

  const netByMemberKey = new Map();
  const idToName = new Map();
  const nameToKey = new Map();

  for (const m of membersRes.rows) {
    const key = `m:${m.id}`;
    idToName.set(m.id, m.name);
    nameToKey.set(String(m.name || '').trim().toLowerCase(), key);
    netByMemberKey.set(key, 0);
  }

  const resolveKey = (memberId, memberName) => {
    if (memberId && netByMemberKey.has(`m:${memberId}`)) return `m:${memberId}`;
    const lower = String(memberName || '').trim().toLowerCase();
    if (lower && nameToKey.has(lower)) return nameToKey.get(lower);
    if (lower) {
      const k = `n:${lower}`;
      if (!netByMemberKey.has(k)) netByMemberKey.set(k, 0);
      return k;
    }
    return null;
  };

  for (const exp of expensesRes.rows) {
    const amt = parseFloat(exp.amount) || 0;
    const payerKey = resolveKey(exp.paid_by_member_id, exp.paid_by_name);
    if (payerKey) {
      netByMemberKey.set(payerKey, (netByMemberKey.get(payerKey) || 0) + amt);
    }
  }

  for (const sh of sharesRes.rows) {
    const key = resolveKey(sh.member_id, idToName.get(sh.member_id));
    if (key) {
      netByMemberKey.set(key, (netByMemberKey.get(key) || 0) - (parseFloat(sh.share_amount) || 0));
    }
  }

  for (const st of settlementsRes.rows) {
    const amt = parseFloat(st.amount) || 0;
    const fromKey = resolveKey(st.from_member_id, st.from_name);
    const toKey = resolveKey(st.to_member_id, st.to_name);
    if (fromKey) netByMemberKey.set(fromKey, (netByMemberKey.get(fromKey) || 0) + amt);
    if (toKey) netByMemberKey.set(toKey, (netByMemberKey.get(toKey) || 0) - amt);
  }

  for (const val of netByMemberKey.values()) {
    if (Math.abs(val) > 0.05) {
      return false;
    }
  }
  return true;
}

/**
 * Helper: Release matured 7-day pending claims whose split group balances are settled
 */
async function releaseEligiblePendingClaims(client, userId) {
  await client.query(
    `INSERT INTO trip_reward_wallet (user_id, pending_points, available_points, total_claimed_points)
     VALUES ($1, 0, 0, 0)
     ON CONFLICT (user_id) DO NOTHING`,
    [userId]
  );

  const maturedRes = await client.query(
    `SELECT id, group_id, points_awarded
     FROM trip_reward_claims
     WHERE user_id = $1
       AND status = 'pending'
       AND release_at <= CURRENT_TIMESTAMP
     ORDER BY id ASC`,
    [userId]
  );

  let releasedTotal = 0;
  for (const claim of maturedRes.rows) {
    const settled = await areAllGroupBalancesSettled(client, claim.group_id);
    if (!settled) continue;

    await client.query(
      `UPDATE trip_reward_claims
       SET status = 'released', released_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [claim.id]
    );
    releasedTotal += Number(claim.points_awarded) || 0;
  }

  if (releasedTotal > 0) {
    await client.query(
      `UPDATE trip_reward_wallet
       SET pending_points = GREATEST(0, pending_points - $2),
           available_points = available_points + $2,
           updated_at = CURRENT_TIMESTAMP
       WHERE user_id = $1`,
      [userId, releasedTotal]
    );
  }
}

async function getTripRewardSummaryForUser(client, userId, planTierInput = 'free') {
  await releaseEligiblePendingClaims(client, userId);

  const planTier = normalizePlanTier(planTierInput);
  const monthlyCap = getMonthlyCapForPlan(planTier);
  const currentMonth = getIstTodayString().slice(0, 7);

  const [walletRes, monthRes, claimsRes] = await Promise.all([
    client.query(
      'SELECT pending_points, available_points, total_claimed_points, updated_at FROM trip_reward_wallet WHERE user_id = $1',
      [userId]
    ),
    client.query(
      `SELECT COALESCE(SUM(points_awarded), 0)::int AS monthly_used
       FROM trip_reward_claims
       WHERE user_id = $1 AND claim_month = $2`,
      [userId, currentMonth]
    ),
    client.query(
      `SELECT c.id, c.group_id, g.title AS group_title, c.claim_month, c.verified_spend,
              c.points_awarded, c.plan_tier, c.status, c.trip_end_date, c.release_at,
              c.released_at, c.created_at
       FROM trip_reward_claims c
       LEFT JOIN split_groups g ON g.id = c.group_id
       WHERE c.user_id = $1
       ORDER BY c.created_at DESC
       LIMIT 30`,
      [userId]
    ),
  ]);

  const wallet = walletRes.rows[0] || {
    pending_points: 0,
    available_points: 0,
    total_claimed_points: 0,
  };
  const monthlyUsedPoints = Number(monthRes.rows[0]?.monthly_used) || 0;
  const monthlyRemaining = Math.max(0, monthlyCap - monthlyUsedPoints);

  return {
    pendingPoints: Number(wallet.pending_points) || 0,
    availablePoints: Number(wallet.available_points) || 0,
    totalRewardPoints: Number(wallet.available_points) || 0,
    totalClaimedPoints: Number(wallet.total_claimed_points) || 0,
    monthlyUsedPoints,
    monthlyCap,
    monthlyRemaining,
    claimMonth: currentMonth,
    planTier,
    capsByPlan: TRIP_REWARD_MONTHLY_CAPS,
    claims: claimsRes.rows.map((c) => ({
      id: c.id,
      groupId: c.group_id,
      groupTitle: c.group_title || 'Trip Split',
      claimMonth: c.claim_month,
      verifiedSpend: parseFloat(c.verified_spend) || 0,
      pointsAwarded: Number(c.points_awarded) || 0,
      planTier: c.plan_tier,
      status: c.status,
      tripEndDate: c.trip_end_date,
      releaseAt: c.release_at,
      releasedAt: c.released_at,
      createdAt: c.created_at,
    })),
  };
}

/**
 * Helper: Merge a second organizer into an existing split ticket as co_organizer
 */
async function mergeCoOrganizerIntoGroup(client, targetGroupId, user, participants = [], req) {
  const groupRes = await client.query('SELECT * FROM split_groups WHERE id = $1 LIMIT 1', [targetGroupId]);
  if (groupRes.rows.length === 0) {
    return null;
  }
  const group = groupRes.rows[0];

  const existingSelfRes = await client.query(
    `SELECT id, role FROM split_group_members
     WHERE group_id = $1 AND (user_id = $2 OR (email IS NOT NULL AND LOWER(email) = LOWER($3)))
     LIMIT 1`,
    [group.id, user.id, user.email || '']
  );

  if (existingSelfRes.rows.length > 0) {
    const existingMember = existingSelfRes.rows[0];
    const nextRole = existingMember.role === 'owner' ? 'owner' : 'co_organizer';
    await client.query(
      `UPDATE split_group_members
       SET user_id = $1,
           role = $2,
           status = 'accepted',
           confirmed = TRUE,
           confirmed_at = COALESCE(confirmed_at, CURRENT_TIMESTAMP)
       WHERE id = $3`,
      [user.id, nextRole, existingMember.id]
    );
  } else {
    await client.query(
      `INSERT INTO split_group_members
         (group_id, user_id, name, email, role, status, is_self, confirmed, confirmed_at)
       VALUES ($1, $2, $3, $4, 'co_organizer', 'accepted', FALSE, TRUE, CURRENT_TIMESTAMP)`,
      [group.id, user.id, user.name || 'Co-Organizer', (user.email || '').toLowerCase() || null]
    );
  }

  // Merge any additional unique friends from second organizer's submission
  if (Array.isArray(participants)) {
    const currentMembersRes = await client.query(
      'SELECT name, email, phone FROM split_group_members WHERE group_id = $1',
      [group.id]
    );
    const existingEmails = new Set(
      currentMembersRes.rows.map((m) => String(m.email || '').trim().toLowerCase()).filter(Boolean)
    );
    const existingPhones = new Set(
      currentMembersRes.rows.map((m) => normalizePhoneDigits(m.phone)).filter(Boolean)
    );
    const allFriendNames = currentMembersRes.rows.map((m) => m.name);

    for (const p of participants) {
      const pName = (p.name || '').trim();
      const pEmail = (p.email || '').trim().toLowerCase();
      const pPhone = (p.phone || p.whatsapp || p.whatsappPhone || '').trim();
      const normPhone = normalizePhoneDigits(pPhone);

      if (!pName || pName.toLowerCase() === 'you') continue;
      if (pEmail && pEmail === String(user.email || '').toLowerCase()) continue;
      if (pEmail && existingEmails.has(pEmail)) continue;
      if (normPhone && existingPhones.has(normPhone)) continue;

      let matchedUserId = null;
      if (pEmail) {
        const uRes = await client.query('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [pEmail]);
        if (uRes.rows.length > 0) matchedUserId = uRes.rows[0].id;
      }

      const token = createConfirmToken();
      await client.query(
        `INSERT INTO split_group_members
           (group_id, user_id, name, email, phone, role, status, is_self, confirm_token, confirmed)
         VALUES ($1, $2, $3, $4, $5, 'member', 'accepted', FALSE, $6, FALSE)`,
        [group.id, matchedUserId, pName, pEmail || null, pPhone || null, token]
      );
      if (pEmail) existingEmails.add(pEmail);
      if (normPhone) existingPhones.add(normPhone);

      if (pEmail) {
        const confirmUrl = getPublicConfirmUrl(req, group.id, token);
        sendTripInviteEmail({
          toEmail: pEmail,
          friendName: pName,
          tripTitle: group.title,
          organizerName: user.name || 'Organizer',
          otherFriends: allFriendNames,
          confirmUrl,
        }).catch(() => {});
      }
    }
  }

  return group;
}

/**
 * =========================================================================
 * STATIC ROUTES (must precede /:groupId numeric routes)
 * =========================================================================
 */

/**
 * GET /api/splits/invitations
 * List all pending group invitations for the authenticated user
 */
router.get('/invitations', authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const userEmail = req.user.email;

    const query = `
      SELECT gm.id AS invitation_id, gm.group_id, g.title AS group_title, g.location, g.currency,
             u.name AS invited_by, gm.created_at
      FROM split_group_members gm
      JOIN split_groups g ON g.id = gm.group_id
      JOIN users u ON u.id = g.owner_id
      WHERE (gm.user_id = $1 OR (gm.email IS NOT NULL AND LOWER(gm.email) = LOWER($2)))
        AND gm.status = 'pending'
      ORDER BY gm.created_at DESC;
    `;

    const result = await pool.query(query, [userId, userEmail]);
    return res.json({
      success: true,
      data: result.rows,
    });
  } catch (err) {
    console.error('Error fetching invitations:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve invitations.',
    });
  }
});

/**
 * GET /api/splits/rewards/summary
 * Retrieve monthly Trip Reward cap, pending 7-day hold balance, and released available balance
 */
const handleGetTripRewardSummary = async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const summary = await getTripRewardSummaryForUser(
      client,
      req.user.id,
      req.query.plan || req.query.planTier || 'free'
    );
    await client.query('COMMIT');
    return res.json({ success: true, data: summary });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error retrieving trip reward summary:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve trip reward summary.',
    });
  } finally {
    client.release();
  }
};

router.get('/rewards/summary', authenticate, handleGetTripRewardSummary);
rewardsRouter.get('/trip-wallet', authenticate, handleGetTripRewardSummary);
rewardsRouter.get('/summary', authenticate, handleGetTripRewardSummary);

/**
 * =========================================================================
 * GROUP LIST & CREATE (aliases: /api/splits & /api/splits/groups)
 * =========================================================================
 */

const handleListGroups = async (req, res) => {
  try {
    const userId = req.user.id;
    const userEmail = req.user.email;

    const query = `
      SELECT DISTINCT g.id, g.title, g.location, g.currency, g.description, g.owner_id,
             g.trip_start_date, g.trip_end_date, g.created_at, g.updated_at,
             (g.owner_id = $1) AS is_owner,
             EXISTS (
               SELECT 1 FROM split_group_members co
               WHERE co.group_id = g.id AND co.user_id = $1 AND co.role = 'co_organizer'
             ) AS is_co_organizer,
             (SELECT COUNT(*) FROM split_group_members WHERE group_id = g.id AND status = 'accepted')::int AS member_count,
             (SELECT COUNT(*) FROM split_group_members WHERE group_id = g.id AND confirmed = TRUE AND role <> 'owner')::int AS confirmed_friends_count,
             (SELECT COUNT(*) FROM split_expenses WHERE group_id = g.id)::int AS expense_count,
             COALESCE((SELECT SUM(amount) FROM split_expenses WHERE group_id = g.id), 0.00)::numeric AS total_outlay,
             COALESCE((SELECT SUM(amount) FROM split_expenses WHERE group_id = g.id AND verified_source <> 'manual'), 0.00)::numeric AS verified_outlay
      FROM split_groups g
      LEFT JOIN split_group_members gm ON gm.group_id = g.id
      WHERE g.owner_id = $1 OR (gm.status = 'accepted' AND (gm.user_id = $1 OR (gm.email IS NOT NULL AND LOWER(gm.email) = LOWER($2))))
      ORDER BY g.created_at DESC;
    `;

    const result = await pool.query(query, [userId, userEmail]);
    return res.json({
      success: true,
      data: result.rows,
    });
  } catch (err) {
    console.error('Error fetching split groups:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve split groups.',
    });
  }
};

router.get(['/', '/groups'], authenticate, handleListGroups);

const handleCreateGroup = async (req, res) => {
  const client = await pool.connect();
  try {
    const userId = req.user.id;
    const userName = req.user.name || 'You';
    const userEmail = req.user.email;

    const {
      title,
      location = '',
      currency = 'INR (₹)',
      description = '',
      participants = [],
      tripStartDate,
      trip_start_date,
      tripEndDate,
      trip_end_date,
      forceCreate = false,
      action,
      mergeTicketId,
      existingTicketId,
    } = req.body;

    // 1. Handle Co-Organizer Merge flow if requested
    const targetMergeId = parseInt(mergeTicketId || existingTicketId, 10);
    if ((action === 'merge' || !isNaN(targetMergeId)) && targetMergeId > 0) {
      await client.query('BEGIN');
      const mergedGroup = await mergeCoOrganizerIntoGroup(
        client,
        targetMergeId,
        req.user,
        participants,
        req
      );
      if (!mergedGroup) {
        await client.query('ROLLBACK');
        return res.status(404).json({ success: false, message: 'Existing trip ticket not found.' });
      }
      const detail = await loadGroupDetailPayload(client, mergedGroup, userId, req, true);
      await client.query('COMMIT');
      return res.status(200).json({
        success: true,
        merged: true,
        role: 'co_organizer',
        message: 'Joined trip as Co-Organizer on unified ledger.',
        data: detail,
      });
    }

    const cleanTitle = (title || '').trim();
    if (!cleanTitle) {
      return res.status(400).json({
        success: false,
        message: 'Ticket title cannot be empty.',
      });
    }

    const cleanLocation = (location || '').trim();
    const todayStr = getIstTodayString();
    const startDate = isValidIsoDate(tripStartDate || trip_start_date)
      ? (tripStartDate || trip_start_date).trim()
      : todayStr;
    const endDate = isValidIsoDate(tripEndDate || trip_end_date)
      ? (tripEndDate || trip_end_date).trim()
      : startDate;

    // 2. Two-Organizer Overlap Detection (±2 days + destination + matching member emails/phones)
    if (!forceCreate && cleanLocation) {
      const candidateEmails = new Set();
      const candidatePhones = new Set();
      if (userEmail) candidateEmails.add(userEmail.trim().toLowerCase());

      if (Array.isArray(participants)) {
        for (const p of participants) {
          const e = String(p?.email || '').trim().toLowerCase();
          const ph = normalizePhoneDigits(p?.phone || p?.whatsapp || p?.whatsappPhone);
          if (e) candidateEmails.add(e);
          if (ph) candidatePhones.add(ph);
        }
      }

      if (candidateEmails.size > 0 || candidatePhones.size > 0) {
        const overlapCandidates = await client.query(
          `SELECT g.id, g.title, g.location, g.trip_start_date, g.trip_end_date, g.created_at,
                  u.name AS organizer_name
           FROM split_groups g
           JOIN users u ON u.id = g.owner_id
           WHERE g.owner_id <> $1
             AND LOWER(TRIM(g.location)) = LOWER(TRIM($2))
             AND COALESCE(g.trip_start_date, g.created_at::date) <= ($3::date + INTERVAL '2 days')
             AND COALESCE(g.trip_end_date, g.trip_start_date, g.created_at::date) >= ($4::date - INTERVAL '2 days')
           ORDER BY g.created_at DESC
           LIMIT 10`,
          [userId, cleanLocation, endDate, startDate]
        );

        for (const cand of overlapCandidates.rows) {
          const candMembersRes = await client.query(
            'SELECT name, email, phone FROM split_group_members WHERE group_id = $1',
            [cand.id]
          );
          const matchedNames = [];
          for (const cm of candMembersRes.rows) {
            const cmEmail = String(cm.email || '').trim().toLowerCase();
            const cmPhone = normalizePhoneDigits(cm.phone);
            if ((cmEmail && candidateEmails.has(cmEmail)) || (cmPhone && candidatePhones.has(cmPhone))) {
              matchedNames.push(cm.name);
            }
          }

          if (matchedNames.length > 0) {
            return res.status(200).json({
              success: false,
              overlapDetected: true,
              existingTicketId: cand.id,
              existingTicketTitle: cand.title,
              location: cand.location,
              organizerName: cand.organizer_name || 'Another Organizer',
              overlappingMembers: matchedNames,
              message: `Overlapping trip found by ${cand.organizer_name || 'Another Organizer'} — Join as Co-Organizer?`,
            });
          }
        }
      }
    }

    await client.query('BEGIN');

    // 3. Create Group
    const groupInsert = `
      INSERT INTO split_groups (title, location, currency, description, owner_id, trip_start_date, trip_end_date)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      RETURNING *;
    `;
    const groupResult = await client.query(groupInsert, [
      cleanTitle,
      cleanLocation,
      (currency || 'INR (₹)').trim(),
      (description || '').trim(),
      userId,
      startDate,
      endDate,
    ]);
    const group = groupResult.rows[0];

    // 4. Add Owner as first member with accepted + confirmed status
    const ownerMemberInsert = `
      INSERT INTO split_group_members (group_id, user_id, name, email, role, status, is_self, confirmed, confirmed_at)
      VALUES ($1, $2, $3, $4, 'owner', 'accepted', true, true, CURRENT_TIMESTAMP)
      RETURNING *;
    `;
    const ownerMemberResult = await client.query(ownerMemberInsert, [
      group.id,
      userId,
      userName,
      userEmail,
    ]);
    const insertedMembers = [ownerMemberResult.rows[0]];
    const friendNamesList = [];

    // 5. Add other participants with unique confirm_token
    if (Array.isArray(participants)) {
      for (const p of participants) {
        const pName = (p.name || '').trim();
        const pEmail = (p.email || '').trim().toLowerCase();
        const pPhone = (p.phone || p.whatsapp || p.whatsappPhone || '').trim();
        const pStatus = (p.status || 'accepted').toLowerCase() === 'pending' ? 'pending' : 'accepted';

        if (!pName || pName.toLowerCase() === 'you' || (pEmail && pEmail === userEmail.toLowerCase())) {
          continue;
        }

        let matchedUserId = null;
        if (pEmail) {
          const userCheck = await client.query(
            'SELECT id FROM users WHERE LOWER(email) = LOWER($1)',
            [pEmail]
          );
          if (userCheck.rows.length > 0) {
            matchedUserId = userCheck.rows[0].id;
          }
        }

        const confirmToken = createConfirmToken();
        const memberInsert = `
          INSERT INTO split_group_members
            (group_id, user_id, name, email, phone, role, status, is_self, confirm_token, confirmed)
          VALUES ($1, $2, $3, $4, $5, 'member', $6, false, $7, false)
          RETURNING *;
        `;
        const memberResult = await client.query(memberInsert, [
          group.id,
          matchedUserId,
          pName,
          pEmail || null,
          pPhone || null,
          pStatus,
          confirmToken,
        ]);
        insertedMembers.push(memberResult.rows[0]);
        friendNamesList.push(pName);
      }
    }

    await client.query('COMMIT');

    // 6. Dispatch invite emails (non-blocking) & build WhatsApp invite payloads
    const invites = [];
    for (const m of insertedMembers) {
      if (m.role === 'owner' || !m.confirm_token) continue;
      const otherFriends = friendNamesList.filter((fn) => fn !== m.name);
      const waPayload = buildWhatsAppInviteData({
        req,
        groupId: group.id,
        tripTitle: group.title,
        organizerName: userName,
        friendName: m.name,
        friendPhone: m.phone,
        otherFriends,
        confirmToken: m.confirm_token,
      });

      if (m.email) {
        sendTripInviteEmail({
          toEmail: m.email,
          friendName: m.name,
          tripTitle: group.title,
          organizerName: userName,
          otherFriends,
          confirmUrl: waPayload.confirmUrl,
        }).catch(() => {});
      }

      invites.push({
        memberId: m.id,
        name: m.name,
        email: m.email,
        phone: m.phone || '',
        confirmToken: m.confirm_token,
        ...waPayload,
      });
    }

    const detail = await loadGroupDetailPayload(pool, group, userId, req, true);

    return res.status(201).json({
      success: true,
      message: 'Split group created successfully.',
      invites,
      data: detail,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error creating split group:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to create split group.',
    });
  } finally {
    client.release();
  }
};

router.post(['/', '/groups'], authenticate, handleCreateGroup);

/**
 * =========================================================================
 * INVITATION ACCEPT / DECLINE / TOKEN CONFIRMATION
 * =========================================================================
 */

const handleAcceptInvitation = async (req, res) => {
  try {
    const groupId = parseInt(req.params.groupId, 10);
    const userId = req.user.id;
    const userEmail = req.user.email;

    if (isNaN(groupId) || groupId <= 0) {
      return res.status(404).json({ success: false, message: 'Group not found.' });
    }

    const result = await pool.query(
      `UPDATE split_group_members
       SET status = 'accepted',
           user_id = $1,
           confirmed = TRUE,
           confirmed_at = COALESCE(confirmed_at, CURRENT_TIMESTAMP)
       WHERE group_id = $2
         AND (user_id = $1 OR (email IS NOT NULL AND LOWER(email) = LOWER($3)))
         AND status = 'pending'
       RETURNING *;`,
      [userId, groupId, userEmail]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'No pending invitation found for this group.',
      });
    }

    return res.json({
      success: true,
      message: 'Invitation accepted successfully.',
      data: result.rows[0],
    });
  } catch (err) {
    console.error('Error accepting invitation:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to accept invitation.',
    });
  }
};

router.post('/groups/:groupId(\\d+)/accept', authenticate, handleAcceptInvitation);
router.post('/:groupId(\\d+)/accept', authenticate, handleAcceptInvitation);

const handleDeclineInvitation = async (req, res) => {
  try {
    const groupId = parseInt(req.params.groupId, 10);
    const userId = req.user.id;
    const userEmail = req.user.email;

    if (isNaN(groupId) || groupId <= 0) {
      return res.status(404).json({ success: false, message: 'Group not found.' });
    }

    const result = await pool.query(
      `UPDATE split_group_members
       SET status = 'declined'
       WHERE group_id = $2
         AND (user_id = $1 OR (email IS NOT NULL AND LOWER(email) = LOWER($3)))
         AND status = 'pending'
       RETURNING *;`,
      [userId, groupId, userEmail]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'No pending invitation found for this group.',
      });
    }

    return res.json({
      success: true,
      message: 'Invitation declined.',
    });
  } catch (err) {
    console.error('Error declining invitation:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to decline invitation.',
    });
  }
};

router.post('/groups/:groupId(\\d+)/decline', authenticate, handleDeclineInvitation);
router.post('/:groupId(\\d+)/decline', authenticate, handleDeclineInvitation);

/**
 * POST /api/splits/:groupId/confirm-member (and /groups/:groupId/confirm-member + GET link support)
 * Confirms a friend via unique confirm_token, marking confirmed = true & confirmed_at = NOW()
 */
const handleConfirmMemberToken = async (req, res) => {
  try {
    const groupId = parseInt(req.params.groupId, 10);
    const token = String(req.body?.token || req.query?.token || '').trim();

    if (isNaN(groupId) || groupId <= 0 || !token) {
      return res.status(400).json({
        success: false,
        message: 'Valid split ticket ID and confirmation token are required.',
      });
    }

    const updateRes = await pool.query(
      `UPDATE split_group_members
       SET confirmed = TRUE,
           confirmed_at = COALESCE(confirmed_at, CURRENT_TIMESTAMP),
           status = 'accepted'
       WHERE group_id = $1 AND confirm_token = $2
       RETURNING id, group_id, user_id, name, email, phone, role, status, confirmed, confirmed_at`,
      [groupId, token]
    );

    if (updateRes.rows.length === 0) {
      if (req.method === 'GET' && req.accepts('html')) {
        return res.status(404).send(
          '<html><body style="font-family:sans-serif;background:#171717;color:#fff;padding:40px;text-align:center;"><h2>Invalid or expired trip invitation link.</h2></body></html>'
        );
      }
      return res.status(404).json({
        success: false,
        message: 'Invalid or expired confirmation token.',
      });
    }

    const member = updateRes.rows[0];
    const [groupRes, allMembersRes] = await Promise.all([
      pool.query(
        `SELECT g.id, g.title, g.owner_id, u.email AS owner_email
         FROM split_groups g
         LEFT JOIN users u ON u.id = g.owner_id
         WHERE g.id = $1`,
        [groupId]
      ),
      pool.query(
        'SELECT id, user_id, email, phone, role, is_self, confirmed FROM split_group_members WHERE group_id = $1',
        [groupId]
      ),
    ]);

    const groupInfo = groupRes.rows[0] || {};
    const ownerMember = allMembersRes.rows.find((m) => m.role === 'owner');
    const confirmedFriendsCount = countDistinctConfirmedFriends(
      allMembersRes.rows,
      groupInfo.owner_id,
      groupInfo.owner_email || ownerMember?.email || '',
      ownerMember?.phone || ''
    );

    if (req.method === 'GET' && req.accepts('html') && !req.headers.accept?.includes('application/json')) {
      return res.status(200).send(`
        <html>
          <head><title>Trip Confirmed — STS FINTECH</title></head>
          <body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#171717;color:#fff;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;">
            <div style="max-width:440px;background:#1f1f1f;border:1px solid rgba(255,255,255,0.12);border-radius:20px;padding:32px;text-align:center;">
              <div style="width:52px;height:52px;border-radius:50%;background:rgba(254,240,138,0.15);color:#FEF08A;display:flex;align-items:center;justify-content:center;margin:0 auto 16px;font-size:24px;">✓</div>
              <h2 style="margin:0 0 8px;color:#FEF08A;">You're Confirmed!</h2>
              <p style="font-size:14px;color:#e5e5e5;line-height:1.5;">
                Hey <strong>${String(member.name || '').replace(/</g, '&lt;')}</strong>, your spot on
                <strong>${String(groupInfo.title || 'the trip').replace(/</g, '&lt;')}</strong> is now confirmed on STS FINTECH.
              </p>
              <p style="font-size:12px;color:#a3a3a3;margin-top:16px;">Confirmed friends: ${confirmedFriendsCount}</p>
            </div>
          </body>
        </html>
      `);
    }

    return res.json({
      success: true,
      message: `${member.name} confirmed participation for ${groupInfo.title || 'trip'}.`,
      data: {
        id: member.id,
        groupId: member.group_id,
        name: member.name,
        confirmed: Boolean(member.confirmed),
        confirmedAt: member.confirmed_at,
        confirmedFriendsCount,
        rule1Passed: confirmedFriendsCount >= 2,
      },
    });
  } catch (err) {
    console.error('Error confirming split member:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to confirm member invitation.',
    });
  }
};

router.post('/groups/:groupId(\\d+)/confirm-member', handleConfirmMemberToken);
router.post('/:groupId(\\d+)/confirm-member', handleConfirmMemberToken);
router.get('/groups/:groupId(\\d+)/confirm-member', handleConfirmMemberToken);
router.get('/:groupId(\\d+)/confirm-member', handleConfirmMemberToken);

/**
 * POST /api/splits/:groupId/merge-co-organizer (and /groups/:groupId/merge-co-organizer)
 */
const handleMergeCoOrganizer = async (req, res) => {
  const client = await pool.connect();
  try {
    const groupId = parseInt(req.params.groupId, 10);
    if (isNaN(groupId) || groupId <= 0) {
      return res.status(404).json({ success: false, message: 'Group not found.' });
    }

    await client.query('BEGIN');
    const mergedGroup = await mergeCoOrganizerIntoGroup(
      client,
      groupId,
      req.user,
      req.body?.participants || [],
      req
    );
    if (!mergedGroup) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Group not found.' });
    }
    const detail = await loadGroupDetailPayload(client, mergedGroup, req.user.id, req, true);
    await client.query('COMMIT');

    return res.json({
      success: true,
      merged: true,
      role: 'co_organizer',
      message: 'Merged into existing trip ticket as Co-Organizer.',
      data: detail,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error merging co-organizer:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to merge as co-organizer.',
    });
  } finally {
    client.release();
  }
};

router.post('/groups/:groupId(\\d+)/merge-co-organizer', authenticate, handleMergeCoOrganizer);
router.post('/:groupId(\\d+)/merge-co-organizer', authenticate, handleMergeCoOrganizer);

/**
 * =========================================================================
 * GROUP DETAIL, UPDATE, DELETE
 * =========================================================================
 */

const handleGetGroupDetails = async (req, res) => {
  try {
    const access = await verifyGroupAccess(req.params.groupId, req.user.id, req.user.email);
    if (!access) {
      return res.status(404).json({
        success: false,
        message: 'Group not found.',
      });
    }

    const detail = await loadGroupDetailPayload(
      pool,
      access.group,
      req.user.id,
      req,
      access.canManageGroup
    );

    return res.json({
      success: true,
      data: detail,
    });
  } catch (err) {
    console.error('Error fetching group details:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve group details.',
    });
  }
};

router.get('/groups/:groupId(\\d+)', authenticate, handleGetGroupDetails);
router.get('/:groupId(\\d+)', authenticate, handleGetGroupDetails);

const handleUpdateGroup = async (req, res) => {
  try {
    const access = await verifyGroupAccess(req.params.groupId, req.user.id, req.user.email);
    if (!access) {
      return res.status(404).json({
        success: false,
        message: 'Group not found.',
      });
    }

    const { title, location, currency, description, tripStartDate, trip_start_date, tripEndDate, trip_end_date } = req.body;
    const cleanTitle = (title || access.group.title).trim();

    if (!cleanTitle) {
      return res.status(400).json({
        success: false,
        message: 'Title cannot be empty.',
      });
    }

    const startVal = isValidIsoDate(tripStartDate || trip_start_date) ? (tripStartDate || trip_start_date).trim() : null;
    const endVal = isValidIsoDate(tripEndDate || trip_end_date) ? (tripEndDate || trip_end_date).trim() : null;

    const updateQuery = `
      UPDATE split_groups
      SET title = $1,
          location = COALESCE($2, location),
          currency = COALESCE($3, currency),
          description = COALESCE($4, description),
          trip_start_date = COALESCE($5, trip_start_date),
          trip_end_date = COALESCE($6, trip_end_date),
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $7
      RETURNING *;
    `;

    const result = await pool.query(updateQuery, [
      cleanTitle,
      location !== undefined ? location.trim() : null,
      currency !== undefined ? currency.trim() : null,
      description !== undefined ? description.trim() : null,
      startVal,
      endVal,
      access.group.id,
    ]);

    return res.json({
      success: true,
      message: 'Group updated successfully.',
      data: result.rows[0],
    });
  } catch (err) {
    console.error('Error updating split group:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to update group.',
    });
  }
};

router.put('/groups/:groupId(\\d+)', authenticate, handleUpdateGroup);
router.put('/:groupId(\\d+)', authenticate, handleUpdateGroup);

const handleDeleteGroup = async (req, res) => {
  try {
    const access = await verifyGroupAccess(req.params.groupId, req.user.id, req.user.email);
    if (!access) {
      return res.status(404).json({
        success: false,
        message: 'Group not found.',
      });
    }

    if (!access.isOwner) {
      return res.status(403).json({
        success: false,
        message: 'Only the group owner can delete this group.',
      });
    }

    await pool.query('DELETE FROM split_groups WHERE id = $1', [access.group.id]);

    return res.json({
      success: true,
      message: 'Group successfully deleted.',
    });
  } catch (err) {
    console.error('Error deleting split group:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to delete group.',
    });
  }
};

router.delete('/groups/:groupId(\\d+)', authenticate, handleDeleteGroup);
router.delete('/:groupId(\\d+)', authenticate, handleDeleteGroup);

/**
 * =========================================================================
 * ADD MEMBER (with confirm_token, email dispatch, WhatsApp invite payload)
 * =========================================================================
 */

const handleAddMember = async (req, res) => {
  try {
    const access = await verifyGroupAccess(req.params.groupId, req.user.id, req.user.email);
    if (!access) {
      return res.status(404).json({
        success: false,
        message: 'Group not found.',
      });
    }

    const { name, email, phone, whatsapp, whatsappPhone, status = 'accepted' } = req.body;
    const cleanName = (name || '').trim();
    const cleanEmail = (email || '').trim().toLowerCase();
    const cleanPhone = (phone || whatsapp || whatsappPhone || '').trim();
    const cleanStatus = status === 'pending' ? 'pending' : 'accepted';

    if (!cleanName) {
      return res.status(400).json({
        success: false,
        message: 'Participant name is required.',
      });
    }

    if (cleanEmail) {
      const dupCheck = await pool.query(
        'SELECT id FROM split_group_members WHERE group_id = $1 AND LOWER(email) = LOWER($2)',
        [access.group.id, cleanEmail]
      );
      if (dupCheck.rows.length > 0) {
        return res.status(400).json({
          success: false,
          message: 'A participant with this email is already in the group.',
        });
      }
    }

    let matchedUserId = null;
    if (cleanEmail) {
      const userCheck = await pool.query('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [cleanEmail]);
      if (userCheck.rows.length > 0) {
        matchedUserId = userCheck.rows[0].id;
      }
    }

    const confirmToken = createConfirmToken();
    const insertQuery = `
      INSERT INTO split_group_members
        (group_id, user_id, name, email, phone, role, status, is_self, confirm_token, confirmed)
      VALUES ($1, $2, $3, $4, $5, 'member', $6, false, $7, false)
      RETURNING *;
    `;
    const result = await pool.query(insertQuery, [
      access.group.id,
      matchedUserId,
      cleanName,
      cleanEmail || null,
      cleanPhone || null,
      cleanStatus,
      confirmToken,
    ]);

    const m = result.rows[0];
    const existingRes = await pool.query(
      "SELECT name FROM split_group_members WHERE group_id = $1 AND id <> $2 AND role <> 'owner'",
      [access.group.id, m.id]
    );
    const otherFriends = existingRes.rows.map((r) => r.name);

    const waPayload = buildWhatsAppInviteData({
      req,
      groupId: access.group.id,
      tripTitle: access.group.title,
      organizerName: access.group.owner_name || req.user.name || 'Organizer',
      friendName: m.name,
      friendPhone: m.phone,
      otherFriends,
      confirmToken: m.confirm_token,
    });

    if (m.email) {
      sendTripInviteEmail({
        toEmail: m.email,
        friendName: m.name,
        tripTitle: access.group.title,
        organizerName: access.group.owner_name || req.user.name || 'Organizer',
        otherFriends,
        confirmUrl: waPayload.confirmUrl,
      }).catch(() => {});
    }

    return res.status(201).json({
      success: true,
      message: 'Participant invited successfully.',
      data: {
        id: m.id,
        name: m.name,
        email: m.email,
        maskedEmail: maskEmail(m.email),
        phone: m.phone || '',
        maskedPhone: maskPhone(m.phone),
        role: m.role,
        status: m.status,
        confirmed: Boolean(m.confirmed),
        confirmedAt: m.confirmed_at || null,
        isSelf: false,
        userId: m.user_id,
        confirmToken: m.confirm_token,
        ...waPayload,
      },
    });
  } catch (err) {
    console.error('Error adding member:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to add participant.',
    });
  }
};

router.post('/groups/:groupId(\\d+)/members', authenticate, handleAddMember);
router.post('/:groupId(\\d+)/members', authenticate, handleAddMember);

/**
 * =========================================================================
 * ADD / UPDATE / DELETE EXPENSE (with Receipt Proof & Duplicate SHA-256 Guard)
 * =========================================================================
 */

const handleAddExpense = async (req, res) => {
  const client = await pool.connect();
  try {
    const access = await verifyGroupAccess(req.params.groupId, req.user.id, req.user.email);
    if (!access) {
      return res.status(404).json({
        success: false,
        message: 'Group not found.',
      });
    }

    const {
      title,
      amount,
      paid_by_name = 'You',
      paid_by_member_id,
      expense_date,
      split_with,
      receiptImageUrl,
      receipt_image_url,
      receiptHash,
      receipt_hash,
      verifiedSource,
      verified_source,
      merchantName,
      merchant_name,
    } = req.body;

    const cleanTitle = (title || '').trim();
    const cleanAmount = parseFloat(amount);

    if (!cleanTitle) {
      return res.status(400).json({
        success: false,
        message: 'Expense title cannot be empty.',
      });
    }
    if (isNaN(cleanAmount) || cleanAmount <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a valid expense amount greater than 0.',
      });
    }

    const cleanDate = expense_date || getIstTodayString();
    const rawReceiptUrl = (receiptImageUrl || receipt_image_url || '').trim() || null;
    const rawMerchant = (merchantName || merchant_name || '').trim() || null;
    const requestedSource = String(verifiedSource || verified_source || '').trim().toLowerCase();
    const resolvedVerifiedSource = ALLOWED_VERIFIED_SOURCES.has(requestedSource)
      ? requestedSource
      : rawReceiptUrl
        ? 'receipt_photo'
        : 'manual';

    let resolvedReceiptHash = String(receiptHash || receipt_hash || '').trim().toLowerCase() || null;
    if (resolvedReceiptHash && !/^[a-f0-9]{64}$/.test(resolvedReceiptHash)) {
      resolvedReceiptHash = crypto
        .createHash('sha256')
        .update(`${resolvedReceiptHash}|${(rawMerchant || cleanTitle).toLowerCase()}|${cleanDate}|${cleanAmount.toFixed(2)}`)
        .digest('hex');
    } else if (!resolvedReceiptHash && rawReceiptUrl) {
      resolvedReceiptHash = crypto
        .createHash('sha256')
        .update(`${rawReceiptUrl}|${(rawMerchant || cleanTitle).toLowerCase()}|${cleanDate}|${cleanAmount.toFixed(2)}`)
        .digest('hex');
    }

    await client.query('BEGIN');

    // Duplicate receipt hash guard within same ticket OR ±2-day overlapping date window
    if (resolvedReceiptHash) {
      const dupReceiptRes = await client.query(
        `SELECT id, group_id
         FROM split_expenses
         WHERE receipt_hash = $1
           AND (
             group_id = $2
             OR expense_date BETWEEN ($3::date - INTERVAL '2 days') AND ($3::date + INTERVAL '2 days')
           )
         LIMIT 1`,
        [resolvedReceiptHash, access.group.id, cleanDate]
      );

      if (dupReceiptRes.rows.length > 0) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          duplicateReceipt: true,
          message: 'Duplicate bill already logged',
        });
      }
    }

    // Resolve paid_by_member_id with strict group ownership check
    let memberId = null;
    let payerName = paid_by_name;

    if (paid_by_member_id) {
      const memberCheck = await client.query(
        'SELECT id, name FROM split_group_members WHERE id = $1 AND group_id = $2',
        [paid_by_member_id, access.group.id]
      );
      if (memberCheck.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          success: false,
          message: 'Member ID does not belong to this split group.',
        });
      }
      memberId = memberCheck.rows[0].id;
      payerName = memberCheck.rows[0].name;
    } else {
      if (paid_by_name === 'You' || paid_by_name === req.user.name) {
        memberId = access.currentMemberId;
        payerName = access.currentMemberName || 'You';
      } else {
        const memberLookup = await client.query(
          'SELECT id, name FROM split_group_members WHERE group_id = $1 AND LOWER(name) = LOWER($2) LIMIT 1',
          [access.group.id, paid_by_name.trim()]
        );
        if (memberLookup.rows.length > 0) {
          memberId = memberLookup.rows[0].id;
          payerName = memberLookup.rows[0].name;
        }
      }
    }

    const insertExpense = `
      INSERT INTO split_expenses (
        group_id, title, amount, paid_by_member_id, paid_by_name, created_by_user_id,
        expense_date, receipt_image_url, receipt_hash, verified_source, merchant_name
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      RETURNING *;
    `;
    const expenseResult = await client.query(insertExpense, [
      access.group.id,
      cleanTitle,
      cleanAmount,
      memberId || null,
      payerName,
      req.user.id,
      cleanDate,
      rawReceiptUrl,
      resolvedReceiptHash,
      resolvedVerifiedSource,
      rawMerchant,
    ]);
    const expense = expenseResult.rows[0];

    let targetMembers = [];
    if (Array.isArray(split_with) && split_with.length > 0) {
      const namesList = split_with.map((n) => n.trim().toLowerCase());
      const resMembers = await client.query(
        'SELECT id, name FROM split_group_members WHERE group_id = $1 AND LOWER(name) = ANY($2)',
        [access.group.id, namesList]
      );
      targetMembers = resMembers.rows;
    }

    if (targetMembers.length === 0) {
      const allMembers = await client.query(
        "SELECT id, name FROM split_group_members WHERE group_id = $1 AND status = 'accepted'",
        [access.group.id]
      );
      targetMembers = allMembers.rows;
    }

    const count = targetMembers.length || 1;
    const shareAmount = Math.round((cleanAmount / count) * 100) / 100;

    for (const m of targetMembers) {
      await client.query(
        `INSERT INTO split_expense_shares (expense_id, member_id, share_amount)
         VALUES ($1, $2, $3)`,
        [expense.id, m.id, shareAmount]
      );
    }

    await client.query('COMMIT');

    return res.status(201).json({
      success: true,
      message: 'Expense added to group successfully.',
      data: {
        id: expense.id,
        title: expense.title,
        amount: parseFloat(expense.amount),
        paidBy: expense.paid_by_name,
        paidByMemberId: expense.paid_by_member_id,
        date: expense.expense_date,
        createdAt: expense.created_at,
        receiptImageUrl: expense.receipt_image_url || null,
        receiptHash: expense.receipt_hash || null,
        verifiedSource: expense.verified_source || 'manual',
        merchantName: expense.merchant_name || null,
        splitWith: targetMembers.map((m) => m.name),
      },
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error adding group expense:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to record group expense.',
    });
  } finally {
    client.release();
  }
};

router.post('/groups/:groupId(\\d+)/expenses', authenticate, handleAddExpense);
router.post('/:groupId(\\d+)/expenses', authenticate, handleAddExpense);

const handleUpdateExpense = async (req, res) => {
  const client = await pool.connect();
  try {
    const access = await verifyGroupAccess(req.params.groupId, req.user.id, req.user.email);
    if (!access) {
      return res.status(404).json({ success: false, message: 'Group not found.' });
    }

    const expenseId = parseInt(req.params.expenseId, 10);
    if (isNaN(expenseId) || expenseId <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid expense ID' });
    }

    const check = await client.query(
      'SELECT id, created_by_user_id FROM split_expenses WHERE id = $1 AND group_id = $2',
      [expenseId, access.group.id]
    );

    if (check.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Expense not found in this group.',
      });
    }

    const expense = check.rows[0];
    if (!access.canManageGroup && expense.created_by_user_id !== req.user.id) {
      return res.status(403).json({
        success: false,
        message: 'Permission denied. Only the expense creator or group organizer can update this expense.',
      });
    }

    const { title, amount } = req.body;
    const cleanTitle = (title || '').trim();
    const cleanAmount = parseFloat(amount);

    if (!cleanTitle || isNaN(cleanAmount) || cleanAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Valid title and positive amount required.' });
    }

    await client.query('BEGIN');

    await client.query(
      'UPDATE split_expenses SET title = $1, amount = $2 WHERE id = $3',
      [cleanTitle, cleanAmount, expenseId]
    );

    const sharesRes = await client.query(
      'SELECT id FROM split_expense_shares WHERE expense_id = $1',
      [expenseId]
    );
    const count = sharesRes.rows.length || 1;
    const shareAmount = Math.round((cleanAmount / count) * 100) / 100;

    await client.query(
      'UPDATE split_expense_shares SET share_amount = $1 WHERE expense_id = $2',
      [shareAmount, expenseId]
    );

    await client.query('COMMIT');

    return res.json({
      success: true,
      message: 'Expense updated successfully.',
      data: { id: expenseId, title: cleanTitle, amount: cleanAmount },
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error updating expense:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to update expense.' });
  } finally {
    client.release();
  }
};

router.put('/groups/:groupId(\\d+)/expenses/:expenseId(\\d+)', authenticate, handleUpdateExpense);
router.put('/:groupId(\\d+)/expenses/:expenseId(\\d+)', authenticate, handleUpdateExpense);

const handleDeleteExpense = async (req, res) => {
  try {
    const access = await verifyGroupAccess(req.params.groupId, req.user.id, req.user.email);
    if (!access) {
      return res.status(404).json({
        success: false,
        message: 'Group not found.',
      });
    }

    const expenseId = parseInt(req.params.expenseId, 10);
    if (isNaN(expenseId) || expenseId <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid expense ID' });
    }

    const check = await pool.query(
      'SELECT id, created_by_user_id FROM split_expenses WHERE id = $1 AND group_id = $2',
      [expenseId, access.group.id]
    );

    if (check.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Expense not found in this group.',
      });
    }

    const expense = check.rows[0];
    if (!access.canManageGroup && expense.created_by_user_id !== req.user.id) {
      return res.status(403).json({
        success: false,
        message: 'Permission denied. Only the expense creator or group organizer can remove this expense.',
      });
    }

    await pool.query('DELETE FROM split_expenses WHERE id = $1', [expenseId]);

    return res.json({
      success: true,
      message: 'Expense successfully deleted.',
    });
  } catch (err) {
    console.error('Error deleting expense:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to delete expense.',
    });
  }
};

router.delete('/groups/:groupId(\\d+)/expenses/:expenseId(\\d+)', authenticate, handleDeleteExpense);
router.delete('/:groupId(\\d+)/expenses/:expenseId(\\d+)', authenticate, handleDeleteExpense);

/**
 * =========================================================================
 * SETTLEMENTS & TRIP REWARD CLAIM (with Rule 1 >=2 confirmed, Verified Spend,
 * Monthly Plan Cap, and 7-Day Pending Settlement Hold)
 * =========================================================================
 */

const handleCreateSettlement = async (req, res) => {
  try {
    const access = await verifyGroupAccess(req.params.groupId, req.user.id, req.user.email);
    if (!access) {
      return res.status(404).json({
        success: false,
        message: 'Group not found.',
      });
    }

    const { from_name, to_name, from_member_id, to_member_id, amount, debt_key, notes = '' } = req.body;

    const cleanFrom = (from_name || '').trim();
    const cleanTo = (to_name || '').trim();
    const cleanAmount = parseFloat(amount);

    if (!cleanFrom || !cleanTo) {
      return res.status(400).json({
        success: false,
        message: 'Both debtor (from) and creditor (to) names are required.',
      });
    }
    if (isNaN(cleanAmount) || cleanAmount <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Valid positive settlement amount required.',
      });
    }

    let fromId = null;
    let toId = null;

    if (from_member_id) {
      const checkFrom = await pool.query(
        'SELECT id, name FROM split_group_members WHERE id = $1 AND group_id = $2',
        [from_member_id, access.group.id]
      );
      if (checkFrom.rows.length === 0) {
        return res.status(400).json({
          success: false,
          message: 'from_member_id does not belong to this group.',
        });
      }
      fromId = checkFrom.rows[0].id;
    }

    if (to_member_id) {
      const checkTo = await pool.query(
        'SELECT id, name FROM split_group_members WHERE id = $1 AND group_id = $2',
        [to_member_id, access.group.id]
      );
      if (checkTo.rows.length === 0) {
        return res.status(400).json({
          success: false,
          message: 'to_member_id does not belong to this group.',
        });
      }
      toId = checkTo.rows[0].id;
    }

    if (!fromId || !toId) {
      const memberRows = await pool.query(
        'SELECT id, name FROM split_group_members WHERE group_id = $1 AND (LOWER(name) = LOWER($2) OR LOWER(name) = LOWER($3))',
        [access.group.id, cleanFrom, cleanTo]
      );
      if (!fromId) {
        const found = memberRows.rows.find((m) => m.name.toLowerCase() === cleanFrom.toLowerCase());
        if (found) fromId = found.id;
      }
      if (!toId) {
        const found = memberRows.rows.find((m) => m.name.toLowerCase() === cleanTo.toLowerCase());
        if (found) toId = found.id;
      }
    }

    const insertQuery = `
      INSERT INTO split_settlements (group_id, from_member_id, from_name, to_member_id, to_name, amount, debt_key, settled_by_user_id, notes)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      RETURNING *;
    `;

    const result = await pool.query(insertQuery, [
      access.group.id,
      fromId,
      cleanFrom,
      toId,
      cleanTo,
      cleanAmount,
      debt_key || null,
      req.user.id,
      (notes || '').trim(),
    ]);

    const settlement = result.rows[0];

    return res.status(201).json({
      success: true,
      message: 'Settlement recorded successfully.',
      data: {
        id: settlement.id,
        from: settlement.from_name,
        to: settlement.to_name,
        amount: parseFloat(settlement.amount),
        debtKey: settlement.debt_key,
        settledAt: settlement.settled_at,
        notes: settlement.notes,
      },
    });
  } catch (err) {
    console.error('Error recording settlement:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to record settlement.',
    });
  }
};

router.post('/groups/:groupId(\\d+)/settlements', authenticate, handleCreateSettlement);
router.post('/:groupId(\\d+)/settlements', authenticate, handleCreateSettlement);

/**
 * POST /api/splits/groups/:groupId/claim-reward (and /api/splits/:groupId/claim-reward)
 * Validates Rule 1 (>=2 confirmed friends), Rule 2 (PDF downloaded), Rule 3 (verified spend >= 2000),
 * enforces monthly plan cap (Free 100, Silver 250, Gold 500, Elite 1000),
 * and credits points into trip_reward_wallet.pending_points with 7-day post-trip hold.
 */
const handleClaimTripReward = async (req, res) => {
  const client = await pool.connect();
  try {
    const access = await verifyGroupAccess(req.params.groupId, req.user.id, req.user.email);
    if (!access) {
      return res.status(404).json({ success: false, message: 'Group not found.' });
    }

    const { planTier: bodyPlanTier, plan, planPdfDownloaded } = req.body || {};
    const planTier = normalizePlanTier(bodyPlanTier || plan || 'free');
    const monthlyCap = getMonthlyCapForPlan(planTier);
    const currentMonth = getIstTodayString().slice(0, 7);

    await client.query('BEGIN');

    await releaseEligiblePendingClaims(client, req.user.id);

    // Rule 1: >= 2 distinct confirmed invited friends
    const membersRes = await client.query(
      'SELECT id, user_id, email, phone, role, is_self, confirmed FROM split_group_members WHERE group_id = $1',
      [access.group.id]
    );
    const ownerMember = membersRes.rows.find((m) => m.role === 'owner');
    const confirmedFriendsCount = countDistinctConfirmedFriends(
      membersRes.rows,
      access.group.owner_id,
      access.group.owner_email || ownerMember?.email || '',
      ownerMember?.phone || ''
    );

    if (confirmedFriendsCount < 2) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        success: false,
        code: 'RULE_1_UNMET',
        confirmedFriendsCount,
        message: `At least 2 invited friends must confirm participation before claiming Trip Rewards (currently ${confirmedFriendsCount}/2).`,
      });
    }

    // Rule 2: Trip Plan PDF downloaded
    if (planPdfDownloaded === false) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        success: false,
        code: 'RULE_2_UNMET',
        message: 'Download the Trip Plan PDF first to satisfy Rule 2.',
      });
    }

    // Rule 3: Verified expenses only (verified_source !== 'manual') > ₹2,000
    const spendRes = await client.query(
      `SELECT
         COALESCE(SUM(CASE WHEN verified_source <> 'manual' THEN amount ELSE 0 END), 0)::numeric AS verified_spend,
         COALESCE(SUM(CASE WHEN verified_source = 'manual' THEN amount ELSE 0 END), 0)::numeric AS manual_spend
       FROM split_expenses
       WHERE group_id = $1`,
      [access.group.id]
    );

    const verifiedSpend = parseFloat(spendRes.rows[0]?.verified_spend) || 0;
    const manualSpend = parseFloat(spendRes.rows[0]?.manual_spend) || 0;

    if (verifiedSpend < 2000) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        success: false,
        code: 'RULE_3_UNMET',
        verifiedSpend,
        manualSpend,
        message: `Verified expenses (receipt photo, UPI SMS, or bank statement) must reach ₹2,000 to unlock Trip Rewards (verified: ₹${verifiedSpend}).`,
      });
    }

    const totalEligiblePoints = Math.floor(verifiedSpend / 500) * 10;

    const priorGroupClaimsRes = await client.query(
      `SELECT COALESCE(SUM(points_awarded), 0)::int AS already_claimed
       FROM trip_reward_claims
       WHERE group_id = $1 AND user_id = $2`,
      [access.group.id, req.user.id]
    );
    const alreadyClaimedForGroup = Number(priorGroupClaimsRes.rows[0]?.already_claimed) || 0;
    const rawClaimable = Math.max(0, totalEligiblePoints - alreadyClaimedForGroup);

    if (rawClaimable <= 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        success: false,
        code: 'ALREADY_CLAIMED',
        message: 'All eligible verified Trip Reward slabs for this ticket have already been claimed.',
      });
    }

    // Monthly plan cap enforcement
    const monthUsedRes = await client.query(
      `SELECT COALESCE(SUM(points_awarded), 0)::int AS monthly_used
       FROM trip_reward_claims
       WHERE user_id = $1 AND claim_month = $2`,
      [req.user.id, currentMonth]
    );
    const monthlyUsed = Number(monthUsedRes.rows[0]?.monthly_used) || 0;
    const monthlyRemaining = Math.max(0, monthlyCap - monthlyUsed);

    if (monthlyRemaining <= 0) {
      await client.query('ROLLBACK');
      return res.status(429).json({
        success: false,
        code: 'MONTHLY_CAP_REACHED',
        monthlyCap,
        monthlyUsed,
        planTier,
        message: `Monthly Trip Reward cap (${monthlyCap} pts/mo for ${planTier} plan) reached.`,
      });
    }

    const pointsToCredit = Math.min(rawClaimable, monthlyRemaining);
    const tripEndDate = access.group.trip_end_date
      ? new Date(access.group.trip_end_date).toISOString().slice(0, 10)
      : access.group.created_at
        ? new Date(access.group.created_at).toISOString().slice(0, 10)
        : getIstTodayString();

    const releaseAtResult = await client.query(
      `SELECT ($1::date + INTERVAL '7 days')::timestamptz AS release_at`,
      [tripEndDate]
    );
    const releaseAt = releaseAtResult.rows[0].release_at;
    const allBalancesSettled = await areAllGroupBalancesSettled(client, access.group.id);

    await client.query(
      `INSERT INTO trip_reward_claims
         (user_id, group_id, claim_month, verified_spend, points_awarded, plan_tier, status, trip_end_date, release_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7, $8)`,
      [
        req.user.id,
        access.group.id,
        currentMonth,
        verifiedSpend,
        pointsToCredit,
        planTier,
        tripEndDate,
        releaseAt,
      ]
    );

    await client.query(
      `INSERT INTO trip_reward_wallet (user_id, pending_points, available_points, total_claimed_points)
       VALUES ($1, $2, 0, $2)
       ON CONFLICT (user_id) DO UPDATE
       SET pending_points = trip_reward_wallet.pending_points + EXCLUDED.pending_points,
           total_claimed_points = trip_reward_wallet.total_claimed_points + EXCLUDED.total_claimed_points,
           updated_at = CURRENT_TIMESTAMP`,
      [req.user.id, pointsToCredit]
    );

    const summary = await getTripRewardSummaryForUser(client, req.user.id, planTier);
    await client.query('COMMIT');

    return res.status(201).json({
      success: true,
      creditedTo: 'pending_points',
      pointsAwarded: pointsToCredit,
      verifiedSpend,
      releaseAt,
      allBalancesSettled,
      message: `+${pointsToCredit} pts credited to Pending (7-Day Settlement Hold). Unlocks on ${new Date(releaseAt).toLocaleDateString('en-IN')} once all group balances are settled.`,
      data: summary,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error claiming trip reward:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to claim trip reward.',
    });
  } finally {
    client.release();
  }
};

router.post('/groups/:groupId(\\d+)/claim-reward', authenticate, handleClaimTripReward);
router.post('/:groupId(\\d+)/claim-reward', authenticate, handleClaimTripReward);
rewardsRouter.post('/claim-trip/:groupId(\\d+)', authenticate, handleClaimTripReward);

module.exports = router;
module.exports.rewardsRouter = rewardsRouter;
