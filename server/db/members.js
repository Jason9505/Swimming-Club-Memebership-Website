import { getPool, initDb } from './index.js'
import { parseDate, formatDisplayDate } from '../services/googleSheets.js'

export function initMembersDb() {
  return initDb()
}

export function getMembersDb() {
  return getPool()
}

function computeExpiryIfMissing(member) {
  if (member.expiryDate || !member.dateJoined) return member
  const joined = parseDate(member.dateJoined)
  if (!joined) return member
  const expiry = new Date(joined)
  expiry.setFullYear(expiry.getFullYear() + 1)
  member.expiryDate = formatDisplayDate(expiry)
  return member
}

export async function upsertMembers(members, spreadsheetLabel) {
  const d = getPool()

  const byId = new Map()
  for (const m of members) {
    const sid = (m.studentId || '').trim()
    if (!sid) continue
    byId.set(sid, m)
  }
  members = [...byId.values()]

  const ids = members.map((m) => m.studentId.trim())
  const names = members.map((m) => m.fullName || '')
  const joined = members.map((m) => m.dateJoined || '')
  const expiries = members.map((m) => m.expiryDate || '')
  const levels = members.map((m) => m.level || '')
  const genders = members.map((m) => m.gender || '')
  const faculties = members.map((m) => m.faculty || '')
  const labels = members.map(() => spreadsheetLabel)

  await d.query(
    `
    INSERT INTO members (student_id, full_name, date_joined, expiry_date, level, gender, faculty, source_spreadsheet, updated_at)
    SELECT t.student_id, t.full_name, t.date_joined, t.expiry_date, t.level, t.gender, t.faculty, t.source_spreadsheet, NOW()
    FROM UNNEST($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[])
      AS t(student_id, full_name, date_joined, expiry_date, level, gender, faculty, source_spreadsheet)
    ON CONFLICT (student_id, source_spreadsheet) DO UPDATE SET
      full_name = CASE WHEN excluded.full_name != '' THEN excluded.full_name ELSE members.full_name END,
      date_joined = CASE WHEN excluded.date_joined != '' THEN excluded.date_joined ELSE members.date_joined END,
      expiry_date = CASE WHEN excluded.expiry_date != '' THEN excluded.expiry_date ELSE members.expiry_date END,
      level = CASE WHEN excluded.level != '' THEN excluded.level ELSE members.level END,
      gender = CASE WHEN excluded.gender != '' THEN excluded.gender ELSE members.gender END,
      faculty = CASE WHEN excluded.faculty != '' THEN excluded.faculty ELSE members.faculty END,
      updated_at = NOW()
    `,
    [ids, names, joined, expiries, levels, genders, faculties, labels]
  )

  return members.length
}

export async function findMember(studentId) {
  const d = getPool()
  const sid = studentId.trim()

  const rows = (
    await d.query(
      `SELECT * FROM members WHERE student_id = $1`,
      [sid]
    )
  ).rows

  if (rows.length === 0) return null

  const best = { ...rows[0] }
  let bestExpiry = parseDate(best.expiry_date)
  let bestJoined = parseDate(best.date_joined)
  for (const row of rows) {
    const expiry = parseDate(row.expiry_date)
    if (expiry && (!bestExpiry || expiry > bestExpiry)) {
      bestExpiry = expiry
      best.expiry_date = row.expiry_date
    }
    const joined = parseDate(row.date_joined)
    if (joined && (!bestJoined || joined > bestJoined)) {
      bestJoined = joined
      best.date_joined = row.date_joined
    } else if (!best.date_joined && row.date_joined) {
      best.date_joined = row.date_joined
    }
    if (!best.level && row.level) best.level = row.level
    if (!best.gender && row.gender) best.gender = row.gender
    if (!best.faculty && row.faculty) best.faculty = row.faculty
    if (!best.full_name && row.full_name) best.full_name = row.full_name
  }

  return computeExpiryIfMissing({
    studentId: best.student_id,
    fullName: best.full_name,
    dateJoined: best.date_joined,
    expiryDate: best.expiry_date,
    level: best.level,
    gender: best.gender,
    faculty: best.faculty,
  })
}

export async function pruneMembers(members, spreadsheetLabel) {
  const ids = members.map(m => (m.studentId || '').trim()).filter(Boolean)
  await getPool().query(
    'DELETE FROM members WHERE source_spreadsheet = $1 AND NOT (student_id = ANY($2::text[]))',
    [spreadsheetLabel, ids]
  )
}

export async function getAllMembersMap() {
  const d = getPool()
  const rows = (await d.query('SELECT * FROM members')).rows
  const map = {}
  const joinedDates = {}

  for (const row of rows) {
    const sid = row.student_id
    if (!sid) continue

    const expiry = parseDate(row.expiry_date)
    const joined = parseDate(row.date_joined)

    if (!map[sid]) {
      map[sid] = {
        studentId: sid,
        fullName: row.full_name,
        dateJoined: row.date_joined,
        expiryDate: row.expiry_date,
        level: row.level,
        gender: row.gender,
        faculty: row.faculty,
      }
      joinedDates[sid] = joined
    } else {
      const existing = map[sid]
      const existingExpiry = parseDate(existing.expiryDate)
      if (expiry && (!existingExpiry || expiry > existingExpiry)) {
        existing.expiryDate = row.expiry_date
      }
      const existingJoined = joinedDates[sid]
      if (joined && (!existingJoined || joined > existingJoined)) {
        joinedDates[sid] = joined
        existing.dateJoined = row.date_joined
      } else if (!existing.dateJoined && row.date_joined) {
        existing.dateJoined = row.date_joined
      }
      if (!existing.level && row.level) existing.level = row.level
      if (!existing.gender && row.gender) existing.gender = row.gender
      if (!existing.faculty && row.faculty) existing.faculty = row.faculty
      if (!existing.fullName && row.full_name) existing.fullName = row.full_name
    }
  }

  for (const sid of Object.keys(map)) {
    computeExpiryIfMissing(map[sid])
  }

  return map
}

export async function clearAllMembers() {
  await getPool().query('DELETE FROM members')
}

export async function pruneStaleMemberRows() {
  const d = getPool()
  const rows = (await d.query(
    `SELECT student_id, date_joined, source_spreadsheet
     FROM members
     WHERE date_joined IS NOT NULL AND date_joined != ''`
  )).rows

  const latest = new Map()
  for (const row of rows) {
    const parsed = parseDate(row.date_joined)
    if (!parsed) continue
    const prev = latest.get(row.student_id)
    if (!prev || parsed > prev) latest.set(row.student_id, parsed)
  }

  const toDelete = []
  for (const row of rows) {
    const best = latest.get(row.student_id)
    const parsed = parseDate(row.date_joined)
    if (!best || !parsed) continue
    if (parsed < best) toDelete.push([row.student_id, row.date_joined, row.source_spreadsheet])
  }

  for (const [sid, joined, src] of toDelete) {
    await d.query(
      `DELETE FROM members WHERE student_id = $1 AND date_joined = $2 AND source_spreadsheet = $3`,
      [sid, joined, src]
    )
  }

  return toDelete.length
}

export async function getMemberCount() {
  const res = await getPool().query('SELECT COUNT(DISTINCT student_id)::int as count FROM members')
  return res.rows[0].count
}
