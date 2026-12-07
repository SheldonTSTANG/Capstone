try { require('dotenv').config(); } catch (_) {}

const express = require('express');
const cors = require('cors');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

const app = express();
const PORT = process.env.PORT || 5000;
const JWT_SECRET = process.env.JWT_SECRET || 'sais_super_secret_capstone_key_2026';

app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(express.static(__dirname));

// Serve index.html first (with fallback to legacy filenames)
app.get('/', (req, res) => {
    const candidates = ['index.html', 'final.html', 'final_4.html', 'final_3.html', 'final_2.html'];
    for (const filename of candidates) {
        const fullPath = path.join(__dirname, filename);
        if (fs.existsSync(fullPath)) {
            return res.sendFile(fullPath);
        }
    }
    res.status(404).send('Frontend HTML file not found.');
});

// =========================================================
// 1. DATABASE INITIALIZATION (RAILWAY PG -> LOCAL PG -> JSON)
// =========================================================
let pool = null;
let useLocalStore = false;
const LOCAL_DB_FILE = path.join(__dirname, 'sais_data.json');
const DEFAULT_TEAMS = ['Basketball', 'Softball', 'Cross Country', 'Baseball', 'Soccer'];
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS teams (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) UNIQUE NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        email VARCHAR(255) UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        role VARCHAR(50) NOT NULL,
        team_name VARCHAR(100)
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS team_name VARCHAR(100);

    CREATE TABLE IF NOT EXISTS student_athletes (
        id SERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        first_name VARCHAR(100) NOT NULL,
        last_name VARCHAR(100) NOT NULL,
        team_name VARCHAR(100),
        jersey_number INT
    );
    ALTER TABLE student_athletes ADD COLUMN IF NOT EXISTS jersey_number INT;

    CREATE TABLE IF NOT EXISTS student_classes (
        id SERIAL PRIMARY KEY,
        student_id TEXT NOT NULL,
        course_code VARCHAR(50) NOT NULL,
        course_name VARCHAR(255) NOT NULL,
        class_start TIMESTAMPTZ,
        class_end TIMESTAMPTZ
    );
    ALTER TABLE student_classes ADD COLUMN IF NOT EXISTS class_start TIMESTAMPTZ;
    ALTER TABLE student_classes ADD COLUMN IF NOT EXISTS class_end TIMESTAMPTZ;

    CREATE TABLE IF NOT EXISTS sport_schedules (
        id SERIAL PRIMARY KEY,
        coach_id TEXT,
        team_name VARCHAR(100) NOT NULL,
        event_title VARCHAR(255) NOT NULL,
        class_start TIMESTAMPTZ NOT NULL,
        class_end TIMESTAMPTZ NOT NULL,
        event_category VARCHAR(30) DEFAULT 'practice',
        opponent VARCHAR(150),
        location VARCHAR(150),
        home_away VARCHAR(20),
        notes TEXT
    );
    ALTER TABLE sport_schedules ADD COLUMN IF NOT EXISTS event_category VARCHAR(30) DEFAULT 'practice';
    ALTER TABLE sport_schedules ADD COLUMN IF NOT EXISTS opponent VARCHAR(150);
    ALTER TABLE sport_schedules ADD COLUMN IF NOT EXISTS location VARCHAR(150);
    ALTER TABLE sport_schedules ADD COLUMN IF NOT EXISTS home_away VARCHAR(20);
    ALTER TABLE sport_schedules ADD COLUMN IF NOT EXISTS notes TEXT;

    CREATE TABLE IF NOT EXISTS obligations (
        id SERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        student_id TEXT,
        team_name VARCHAR(100),
        title VARCHAR(255) NOT NULL,
        category VARCHAR(50) DEFAULT 'Other',
        location VARCHAR(150),
        notes TEXT,
        class_start TIMESTAMPTZ NOT NULL,
        class_end TIMESTAMPTZ NOT NULL
    );

    DO $$
    BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_class_time_order') THEN
            ALTER TABLE student_classes ADD CONSTRAINT chk_class_time_order CHECK (class_end > class_start);
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_sport_time_order') THEN
            ALTER TABLE sport_schedules ADD CONSTRAINT chk_sport_time_order CHECK (class_end > class_start);
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_obligation_time_order') THEN
            ALTER TABLE obligations ADD CONSTRAINT chk_obligation_time_order CHECK (class_end > class_start);
        END IF;
    EXCEPTION WHEN OTHERS THEN
        NULL;
    END $$;
`;

function loadLocalStore() {
    if (!fs.existsSync(LOCAL_DB_FILE)) {
        const initial = {
            teams: DEFAULT_TEAMS.map((name, idx) => ({ id: idx + 1, name })),
            users: [],
            student_athletes: [],
            student_classes: [],
            sport_schedules: [],
            obligations: []
        };
        fs.writeFileSync(LOCAL_DB_FILE, JSON.stringify(initial, null, 2));
        return initial;
    }
    try {
        const parsed = JSON.parse(fs.readFileSync(LOCAL_DB_FILE, 'utf8'));
        if (!Array.isArray(parsed.teams) || parsed.teams.length === 0) {
            parsed.teams = DEFAULT_TEAMS.map((name, idx) => ({ id: idx + 1, name }));
        }
        if (!Array.isArray(parsed.users)) parsed.users = [];
        if (!Array.isArray(parsed.student_athletes)) parsed.student_athletes = [];
        if (!Array.isArray(parsed.student_classes)) parsed.student_classes = [];
        if (!Array.isArray(parsed.sport_schedules)) parsed.sport_schedules = [];
        if (!Array.isArray(parsed.obligations)) parsed.obligations = [];
        return parsed;
    } catch {
        return {
            teams: DEFAULT_TEAMS.map((name, idx) => ({ id: idx + 1, name })),
            users: [],
            student_athletes: [],
            student_classes: [],
            sport_schedules: [],
            obligations: []
        };
    }
}

function saveLocalStore(data) {
    fs.writeFileSync(LOCAL_DB_FILE, JSON.stringify(data, null, 2));
}

async function seedDefaultTeams(client) {
    const countRes = await client.query('SELECT COUNT(*)::INT AS cnt FROM teams;');
    if (countRes.rows[0].cnt === 0) {
        for (const t of DEFAULT_TEAMS) {
            await client.query('INSERT INTO teams (name) VALUES ($1) ON CONFLICT (name) DO NOTHING;', [t]);
        }
    }
}

async function initDatabase() {
    // 1. Railway / Cloud PostgreSQL via DATABASE_URL
    if (process.env.DATABASE_URL) {
        try {
            const isLocal = process.env.DATABASE_URL.includes('localhost') || process.env.DATABASE_URL.includes('127.0.0.1');
            const cloudPool = new Pool({
                connectionString: process.env.DATABASE_URL,
                ssl: isLocal ? false : { rejectUnauthorized: false }
            });
            const client = await cloudPool.connect();
            await client.query(SCHEMA_SQL);
            await seedDefaultTeams(client);
            client.release();
            pool = cloudPool;
            useLocalStore = false;
            console.log('Connected to Railway PostgreSQL successfully.');
            return;
        } catch (err) {
            console.error('Failed to connect via DATABASE_URL:', err.message);
        }
    }

    // 2. Local Windows PostgreSQL fallback
    const candidatePasswords = [
        process.env.DB_PASSWORD,
        'EsportsisSport#1',
        'postgres',
        '',
        'password',
        'admin'
    ].filter(p => p !== undefined);

    for (const pwd of candidatePasswords) {
        const cleanPwd = String(pwd).replace(/^["']|["']$/g, '');
        const testPool = new Pool({
            user: process.env.DB_USER || 'postgres',
            host: process.env.DB_HOST || 'localhost',
            database: process.env.DB_NAME || 'postgres',
            password: cleanPwd,
            port: parseInt(process.env.DB_PORT, 10) || 5432,
            connectionTimeoutMillis: 1500,
        });

        try {
            const client = await testPool.connect();
            await client.query(SCHEMA_SQL);
            await seedDefaultTeams(client);
            client.release();
            pool = testPool;
            useLocalStore = false;
            console.log('Connected to local PostgreSQL successfully.');
            return;
        } catch (err) {
            await testPool.end().catch(() => {});
        }
    }

    // 3. Local JSON Store Fallback
    useLocalStore = true;
    loadLocalStore();
    console.log('Using local sais_data.json store.');
}

// =========================================================
// 2. AUTH, VALIDATION & TIME HELPERS
// =========================================================
async function hashPassword(plainPassword) {
    return await bcrypt.hash(plainPassword, 10);
}

function generateAccessToken(user) {
    return jwt.sign(
        { userId: user.id, email: user.email, role: user.role, teamName: user.team_name },
        JWT_SECRET,
        { expiresIn: '8h' }
    );
}

function authenticateToken(req, res, next) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) return res.status(401).json({ error: 'Access token missing' });

    jwt.verify(token, JWT_SECRET, (err, user) => {
        if (err) return res.status(403).json({ error: 'Invalid or expired token' });
        req.user = user;
        next();
    });
}

function requireAdmin(req, res, next) {
    if (req.user?.role !== 'admin') {
        return res.status(403).json({ error: 'Administrator privileges required.' });
    }
    next();
}

function validateScheduleBlocks(blocks, label = 'Schedule') {
    if (!Array.isArray(blocks) || blocks.length === 0) {
        return `${label} must include at least one valid time block.`;
    }
    for (const block of blocks) {
        const start = new Date(block.classStart);
        const end = new Date(block.classEnd);
        if (isNaN(start.getTime()) || isNaN(end.getTime())) {
            return `${label} contains an invalid timestamp.`;
        }
        if (end <= start) {
            return `${label} end time must be after start time.`;
        }
        const durationHours = (end - start) / (1000 * 60 * 60);
        if (durationHours > 12) {
            return `${label} block cannot exceed 12 continuous hours.`;
        }
    }
    return null;
}

function parseWallClock(isoString, tzOffsetMinutes = 300) {
    const ms = Date.parse(isoString);
    if (isNaN(ms)) return null;
    const shifted = new Date(ms - (tzOffsetMinutes * 60000));
    return {
        day: shifted.getUTCDay(),
        minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes()
    };
}

function extractInterval(startIso, endIso, tzOffsetMinutes = 300) {
    const s = parseWallClock(startIso, tzOffsetMinutes);
    const e = parseWallClock(endIso, tzOffsetMinutes);
    if (!s || !e) return null;
    let startMin = s.minutes;
    let endMin = e.minutes;
    if (endMin <= startMin) {
        if (endMin + 720 > startMin && endMin + 720 <= 1440) {
            endMin += 720;
        } else {
            endMin = Math.min(startMin + 60, 1440);
        }
    }
    return { day: s.day, startMin, endMin };
}

function formatMinutes(totalMin) {
    const h = Math.floor(totalMin / 60) % 24;
    const m = Math.round(totalMin % 60);
    const period = h >= 12 ? 'PM' : 'AM';
    const hr12 = h % 12 === 0 ? 12 : h % 12;
    return `${hr12}:${m < 10 ? '0' + m : m} ${period}`;
}

function normalizeTeam(t) {
    return (t || '').toLowerCase().trim();
}

function normalizeSportCategory(cat) {
    const c = (cat || 'practice').toLowerCase().trim();
    if (c === 'game' || c === 'games') return 'game';
    if (c === 'obligation' || c === 'obligations' || c === 'other') return 'obligation';
    return 'practice';
}

async function fetchDomainDataset() {
    if (useLocalStore || !pool) {
        const store = loadLocalStore();
        return {
            teams: store.teams || [],
            users: store.users || [],
            athletes: store.student_athletes || [],
            classes: store.student_classes || [],
            sports: store.sport_schedules || [],
            obligations: store.obligations || []
        };
    }

    const [teamsRes, usersRes, athRes, clsRes, sptRes, oblRes] = await Promise.all([
        pool.query('SELECT id, name FROM teams ORDER BY name ASC;'),
        pool.query('SELECT id, email, role, team_name FROM users ORDER BY id ASC;'),
        pool.query('SELECT id, user_id, first_name, last_name, team_name, jersey_number FROM student_athletes ORDER BY id ASC;'),
        pool.query('SELECT id, student_id, course_code, course_name, class_start, class_end FROM student_classes WHERE class_start IS NOT NULL AND class_end IS NOT NULL ORDER BY class_start ASC;'),
        pool.query('SELECT id, coach_id, team_name, event_title, class_start, class_end, COALESCE(event_category, \'practice\') AS event_category, opponent, location, home_away, notes FROM sport_schedules WHERE class_start IS NOT NULL AND class_end IS NOT NULL ORDER BY class_start ASC;'),
        pool.query('SELECT id, user_id, student_id, team_name, title, category, location, notes, class_start, class_end FROM obligations WHERE class_start IS NOT NULL AND class_end IS NOT NULL ORDER BY class_start ASC;')
    ]);

    return {
        teams: teamsRes.rows,
        users: usersRes.rows,
        athletes: athRes.rows,
        classes: clsRes.rows,
        sports: sptRes.rows,
        obligations: oblRes.rows
    };
}

// =========================================================
// 3. TEAMS ENDPOINTS (PUBLIC LIST + ADMIN CREATE/DELETE)
// =========================================================
app.get('/teams', async (req, res) => {
    try {
        if (useLocalStore || !pool) {
            const store = loadLocalStore();
            return res.json(store.teams.sort((a, b) => a.name.localeCompare(b.name)));
        }
        const result = await pool.query('SELECT id, name FROM teams ORDER BY name ASC;');
        res.json(result.rows);
    } catch (err) {
        console.error('Fetch teams error:', err.message);
        res.status(500).json({ error: 'Failed to load teams.' });
    }
});

app.post('/teams', authenticateToken, requireAdmin, async (req, res) => {
    const cleanName = (req.body.name || '').trim();
    if (!cleanName || cleanName.length < 2) {
        return res.status(400).json({ error: 'Team name must be at least 2 characters.' });
    }

    try {
        if (useLocalStore || !pool) {
            const store = loadLocalStore();
            if (store.teams.some(t => normalizeTeam(t.name) === normalizeTeam(cleanName))) {
                return res.status(409).json({ error: 'Team already exists.' });
            }
            const nextId = store.teams.reduce((m, t) => Math.max(m, Number(t.id) || 0), 0) + 1;
            const newTeam = { id: nextId, name: cleanName };
            store.teams.push(newTeam);
            saveLocalStore(store);
            return res.status(201).json(newTeam);
        }

        const result = await pool.query(
            'INSERT INTO teams (name) VALUES ($1) RETURNING id, name;',
            [cleanName]
        );
        res.status(201).json(result.rows[0]);
    } catch (err) {
        if (err.code === '23505') return res.status(409).json({ error: 'Team already exists.' });
        console.error('Create team error:', err.message);
        res.status(500).json({ error: 'Failed to create team.' });
    }
});

app.delete('/teams/:id', authenticateToken, requireAdmin, async (req, res) => {
    const teamId = String(req.params.id);
    try {
        if (useLocalStore || !pool) {
            const store = loadLocalStore();
            const idx = store.teams.findIndex(t => String(t.id) === teamId);
            if (idx === -1) return res.status(404).json({ error: 'Team not found.' });
            const removed = store.teams.splice(idx, 1)[0];
            saveLocalStore(store);
            return res.json({ message: `Deleted team "${removed.name}".` });
        }

        const result = await pool.query('DELETE FROM teams WHERE CAST(id AS TEXT) = $1 RETURNING name;', [teamId]);
        if (result.rows.length === 0) return res.status(404).json({ error: 'Team not found.' });
        res.json({ message: `Deleted team "${result.rows[0].name}".` });
    } catch (err) {
        console.error('Delete team error:', err.message);
        res.status(500).json({ error: 'Failed to delete team.' });
    }
});

// =========================================================
// 4. REGISTER, LOGIN, RESET PASSWORD
// =========================================================
app.post('/register', async (req, res) => {
    const { email, password, role, firstName, lastName, teamName, jerseyNumber, classes, sportSchedules } = req.body;

    if (!email || !password || !role) {
        return res.status(400).json({ error: 'Email, password, and role are required.' });
    }
    if (password.length < 6) {
        return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    }

    const allowedRoles = ['coach', 'admin', 'student_athlete'];
    if (!allowedRoles.includes(role)) {
        return res.status(400).json({ error: 'Invalid system role selected.' });
    }

    if (role === 'student_athlete' && Array.isArray(classes) && classes.length > 0) {
        const errMsg = validateScheduleBlocks(classes, 'Academic class schedule');
        if (errMsg) return res.status(400).json({ error: errMsg });
    } else if (role === 'coach' && Array.isArray(sportSchedules) && sportSchedules.length > 0) {
        const errMsg = validateScheduleBlocks(sportSchedules, 'Team sport schedule');
        if (errMsg) return res.status(400).json({ error: errMsg });
    }

    const cleanEmail = email.trim().toLowerCase();
    const assignedTeam = (role === 'admin') ? null : (teamName?.trim() || 'Basketball');
    const cleanJersey = (!jerseyNumber || isNaN(parseInt(jerseyNumber, 10))) ? null : parseInt(jerseyNumber, 10);

    try {
        const passwordHash = await hashPassword(password);

        if (useLocalStore || !pool) {
            const store = loadLocalStore();
            if (store.users.some(u => u.email.toLowerCase() === cleanEmail)) {
                return res.status(409).json({ error: 'Email already registered.' });
            }

            const newUser = {
                id: crypto.randomUUID(),
                email: cleanEmail,
                password_hash: passwordHash,
                role,
                team_name: assignedTeam
            };
            store.users.push(newUser);

            if (role === 'student_athlete') {
                const athleteId = crypto.randomUUID();
                store.student_athletes.push({
                    id: athleteId,
                    user_id: newUser.id,
                    first_name: firstName?.trim() || 'Alex',
                    last_name: lastName?.trim() || 'Taylor',
                    team_name: assignedTeam,
                    jersey_number: cleanJersey
                });

                if (Array.isArray(classes)) {
                    for (const item of classes) {
                        if (item.courseCode && item.courseName && item.classStart && item.classEnd) {
                            store.student_classes.push({
                                id: crypto.randomUUID(),
                                student_id: athleteId,
                                course_code: item.courseCode.trim(),
                                course_name: item.courseName.trim(),
                                class_start: item.classStart,
                                class_end: item.classEnd
                            });
                        }
                    }
                }
            } else if (role === 'coach' && Array.isArray(sportSchedules)) {
                for (const item of sportSchedules) {
                    if (item.eventTitle && item.classStart && item.classEnd) {
                        store.sport_schedules.push({
                            id: crypto.randomUUID(),
                            coach_id: newUser.id,
                            team_name: assignedTeam,
                            event_title: item.eventTitle.trim(),
                            class_start: item.classStart,
                            class_end: item.classEnd,
                            event_category: normalizeSportCategory(item.eventCategory),
                            opponent: item.opponent?.trim() || null,
                            location: item.location?.trim() || null,
                            home_away: item.homeAway?.trim() || null,
                            notes: item.notes?.trim() || null
                        });
                    }
                }
            }

            saveLocalStore(store);
            const token = generateAccessToken(newUser);
            return res.status(201).json({
                message: 'User registered successfully',
                token,
                user: { id: newUser.id, email: newUser.email, role: newUser.role, teamName: newUser.team_name }
            });
        }

        const client = await pool.connect();
        try {
            await client.query('BEGIN');

            const userResult = await client.query(
                `INSERT INTO users (email, password_hash, role, team_name)
                 VALUES ($1, $2, $3, $4)
                 RETURNING id, email, role, team_name;`,
                [cleanEmail, passwordHash, role, assignedTeam]
            );
            const newUser = userResult.rows[0];

            if (role === 'student_athlete') {
                const athleteResult = await client.query(
                    `INSERT INTO student_athletes (user_id, first_name, last_name, team_name, jersey_number)
                     VALUES ($1, $2, $3, $4, $5)
                     RETURNING id;`,
                    [String(newUser.id), firstName?.trim() || 'Alex', lastName?.trim() || 'Taylor', assignedTeam, cleanJersey]
                );
                const athleteId = athleteResult.rows[0].id;

                if (Array.isArray(classes)) {
                    for (const item of classes) {
                        if (item.courseCode && item.courseName && item.classStart && item.classEnd) {
                            await client.query(
                                `INSERT INTO student_classes (student_id, course_code, course_name, class_start, class_end)
                                 VALUES ($1, $2, $3, $4, $5);`,
                                [String(athleteId), item.courseCode.trim(), item.courseName.trim(), item.classStart, item.classEnd]
                            );
                        }
                    }
                }
            } else if (role === 'coach' && Array.isArray(sportSchedules)) {
                for (const item of sportSchedules) {
                    if (item.eventTitle && item.classStart && item.classEnd) {
                        await client.query(
                            `INSERT INTO sport_schedules (coach_id, team_name, event_title, class_start, class_end, event_category, opponent, location, home_away, notes)
                             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10);`,
                            [
                                String(newUser.id),
                                assignedTeam,
                                item.eventTitle.trim(),
                                item.classStart,
                                item.classEnd,
                                normalizeSportCategory(item.eventCategory),
                                item.opponent?.trim() || null,
                                item.location?.trim() || null,
                                item.homeAway?.trim() || null,
                                item.notes?.trim() || null
                            ]
                        );
                    }
                }
            }

            await client.query('COMMIT');
            const token = generateAccessToken(newUser);
            return res.status(201).json({
                message: 'User registered successfully',
                token,
                user: { id: newUser.id, email: newUser.email, role: newUser.role, teamName: newUser.team_name }
            });
        } catch (dbErr) {
            await client.query('ROLLBACK');
            throw dbErr;
        } finally {
            client.release();
        }
    } catch (err) {
        console.error('Registration Error:', err.message);
        if (err.code === '23505') return res.status(409).json({ error: 'Email already registered.' });
        return res.status(500).json({ error: `Registration failed: ${err.message}` });
    }
});

app.post('/login', async (req, res) => {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'Email and password are required' });

    const cleanEmail = email.trim().toLowerCase();
    try {
        let user = null;
        if (useLocalStore || !pool) {
            const store = loadLocalStore();
            user = store.users.find(u => u.email.toLowerCase() === cleanEmail);
        } else {
            const result = await pool.query(
                'SELECT id, email, password_hash, role, team_name FROM users WHERE LOWER(email) = $1',
                [cleanEmail]
            );
            user = result.rows[0];
        }

        if (!user || !(await bcrypt.compare(password, user.password_hash))) {
            return res.status(401).json({ error: 'Invalid email or password' });
        }

        const token = generateAccessToken(user);
        res.json({
            token,
            user: { id: user.id, email: user.email, role: user.role, teamName: user.team_name }
        });
    } catch (err) {
        console.error('Login error:', err.message);
        res.status(500).json({ error: 'Server error during authentication' });
    }
});

app.post('/reset-password', async (req, res) => {
    const { email, newPassword } = req.body;
    if (!email || !newPassword || newPassword.length < 6) {
        return res.status(400).json({ error: 'Valid email and password (min 6 chars) required.' });
    }
    const cleanEmail = email.trim().toLowerCase();

    try {
        const newPasswordHash = await hashPassword(newPassword);
        if (useLocalStore || !pool) {
            const store = loadLocalStore();
            const user = store.users.find(u => u.email.toLowerCase() === cleanEmail);
            if (!user) return res.status(404).json({ error: 'No account found with that email address.' });
            user.password_hash = newPasswordHash;
            saveLocalStore(store);
            return res.json({ message: 'Password updated successfully. You can now log in.' });
        }

        const result = await pool.query(
            'UPDATE users SET password_hash = $1 WHERE LOWER(email) = $2 RETURNING id',
            [newPasswordHash, cleanEmail]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'No account found with that email address.' });
        }
        res.json({ message: 'Password updated successfully. You can now log in.' });
    } catch (err) {
        console.error('Password reset error:', err.message);
        res.status(500).json({ error: 'Server error while resetting password.' });
    }
});

// =========================================================
// 5. ADMIN ACCOUNT MANAGEMENT (LIST, CREATE, DELETE)
// =========================================================
app.get('/admin/users', authenticateToken, requireAdmin, async (req, res) => {
    try {
        const ds = await fetchDomainDataset();
        const athleteByUserId = new Map(ds.athletes.map(a => [String(a.user_id), a]));
        const list = ds.users.map(u => {
            const ath = athleteByUserId.get(String(u.id));
            return {
                id: u.id,
                email: u.email,
                role: u.role,
                teamName: u.team_name || ath?.team_name || null,
                firstName: ath?.first_name || null,
                lastName: ath?.last_name || null,
                jerseyNumber: ath?.jersey_number ?? null
            };
        });
        res.json(list);
    } catch (err) {
        console.error('List users error:', err.message);
        res.status(500).json({ error: 'Failed to retrieve accounts.' });
    }
});

app.post('/admin/users', authenticateToken, requireAdmin, async (req, res) => {
    const { email, password, role, firstName, lastName, teamName, jerseyNumber } = req.body;
    if (!email || !password || !role) {
        return res.status(400).json({ error: 'Email, password, and role are required.' });
    }
    if (password.length < 6) {
        return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    }
    if (!['admin', 'coach', 'student_athlete'].includes(role)) {
        return res.status(400).json({ error: 'Invalid role.' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const assignedTeam = role === 'admin' ? null : (teamName?.trim() || 'Basketball');
    const cleanJersey = (!jerseyNumber || isNaN(parseInt(jerseyNumber, 10))) ? null : parseInt(jerseyNumber, 10);

    try {
        const passwordHash = await hashPassword(password);

        if (useLocalStore || !pool) {
            const store = loadLocalStore();
            if (store.users.some(u => u.email.toLowerCase() === cleanEmail)) {
                return res.status(409).json({ error: 'Email already registered.' });
            }
            const newUser = {
                id: crypto.randomUUID(),
                email: cleanEmail,
                password_hash: passwordHash,
                role,
                team_name: assignedTeam
            };
            store.users.push(newUser);
            if (role === 'student_athlete') {
                store.student_athletes.push({
                    id: crypto.randomUUID(),
                    user_id: newUser.id,
                    first_name: firstName?.trim() || 'Alex',
                    last_name: lastName?.trim() || 'Taylor',
                    team_name: assignedTeam,
                    jersey_number: cleanJersey
                });
            }
            saveLocalStore(store);
            return res.status(201).json({
                message: 'Account created.',
                user: { id: newUser.id, email: newUser.email, role: newUser.role, teamName: newUser.team_name }
            });
        }

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const userRes = await client.query(
                `INSERT INTO users (email, password_hash, role, team_name)
                 VALUES ($1, $2, $3, $4)
                 RETURNING id, email, role, team_name;`,
                [cleanEmail, passwordHash, role, assignedTeam]
            );
            const newUser = userRes.rows[0];
            if (role === 'student_athlete') {
                await client.query(
                    `INSERT INTO student_athletes (user_id, first_name, last_name, team_name, jersey_number)
                     VALUES ($1, $2, $3, $4, $5);`,
                    [String(newUser.id), firstName?.trim() || 'Alex', lastName?.trim() || 'Taylor', assignedTeam, cleanJersey]
                );
            }
            await client.query('COMMIT');
            return res.status(201).json({
                message: 'Account created.',
                user: { id: newUser.id, email: newUser.email, role: newUser.role, teamName: newUser.team_name }
            });
        } catch (dbErr) {
            await client.query('ROLLBACK');
            throw dbErr;
        } finally {
            client.release();
        }
    } catch (err) {
        if (err.code === '23505') return res.status(409).json({ error: 'Email already registered.' });
        console.error('Admin create user error:', err.message);
        res.status(500).json({ error: 'Failed to create account.' });
    }
});

app.delete('/admin/users/:id', authenticateToken, requireAdmin, async (req, res) => {
    const targetId = String(req.params.id);
    if (String(req.user.userId) === targetId) {
        return res.status(400).json({ error: 'You cannot delete your own currently logged-in admin account.' });
    }

    try {
        if (useLocalStore || !pool) {
            const store = loadLocalStore();
            const uIdx = store.users.findIndex(u => String(u.id) === targetId);
            if (uIdx === -1) return res.status(404).json({ error: 'Account not found.' });
            const removedUser = store.users.splice(uIdx, 1)[0];
            const removedAthleteIds = new Set(
                store.student_athletes.filter(a => String(a.user_id) === targetId).map(a => String(a.id))
            );
            store.student_athletes = store.student_athletes.filter(a => String(a.user_id) !== targetId);
            store.student_classes = store.student_classes.filter(c => !removedAthleteIds.has(String(c.student_id)));
            store.obligations = store.obligations.filter(o => String(o.user_id) !== targetId);
            saveLocalStore(store);
            return res.json({ message: `Deleted account ${removedUser.email}.` });
        }

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const athRes = await client.query(
                'SELECT id FROM student_athletes WHERE CAST(user_id AS TEXT) = $1;',
                [targetId]
            );
            for (const row of athRes.rows) {
                await client.query('DELETE FROM student_classes WHERE CAST(student_id AS TEXT) = $1;', [String(row.id)]);
            }
            await client.query('DELETE FROM student_athletes WHERE CAST(user_id AS TEXT) = $1;', [targetId]);
            await client.query('DELETE FROM obligations WHERE CAST(user_id AS TEXT) = $1;', [targetId]);
            const delRes = await client.query('DELETE FROM users WHERE CAST(id AS TEXT) = $1 RETURNING email;', [targetId]);
            if (delRes.rows.length === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({ error: 'Account not found.' });
            }
            await client.query('COMMIT');
            res.json({ message: `Deleted account ${delRes.rows[0].email}.` });
        } catch (dbErr) {
            await client.query('ROLLBACK');
            throw dbErr;
        } finally {
            client.release();
        }
    } catch (err) {
        console.error('Admin delete user error:', err.message);
        res.status(500).json({ error: 'Failed to delete account.' });
    }
});

// =========================================================
// 6. ATHLETE CLASS UPLOAD / ADD & PERSONAL OBLIGATIONS
// =========================================================
app.post('/student-classes', authenticateToken, async (req, res) => {
    const { userId, role, teamName } = req.user;
    if (role !== 'student_athlete') {
        return res.status(403).json({ error: 'Only student-athletes can upload personal academic classes.' });
    }

    const { classes, replaceExisting } = req.body;
    const validationErr = validateScheduleBlocks(classes, 'Academic class schedule');
    if (validationErr) return res.status(400).json({ error: validationErr });

    try {
        if (useLocalStore || !pool) {
            const store = loadLocalStore();
            let athlete = store.student_athletes.find(a => String(a.user_id) === String(userId));
            if (!athlete) {
                athlete = {
                    id: crypto.randomUUID(),
                    user_id: userId,
                    first_name: 'Student',
                    last_name: 'Athlete',
                    team_name: teamName || 'Basketball',
                    jersey_number: null
                };
                store.student_athletes.push(athlete);
            }

            if (replaceExisting) {
                store.student_classes = store.student_classes.filter(c => String(c.student_id) !== String(athlete.id));
            }

            let added = 0;
            for (const item of classes) {
                if (item.courseCode && item.courseName && item.classStart && item.classEnd) {
                    store.student_classes.push({
                        id: crypto.randomUUID(),
                        student_id: athlete.id,
                        course_code: item.courseCode.trim(),
                        course_name: item.courseName.trim(),
                        class_start: item.classStart,
                        class_end: item.classEnd
                    });
                    added++;
                }
            }
            saveLocalStore(store);
            return res.status(201).json({ message: `Saved ${added} class session(s).`, count: added });
        }

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            let athRes = await client.query(
                'SELECT id FROM student_athletes WHERE CAST(user_id AS TEXT) = $1 LIMIT 1;',
                [String(userId)]
            );
            let athleteId;
            if (athRes.rows.length === 0) {
                const insAth = await client.query(
                    `INSERT INTO student_athletes (user_id, first_name, last_name, team_name)
                     VALUES ($1, 'Student', 'Athlete', $2) RETURNING id;`,
                    [String(userId), teamName || 'Basketball']
                );
                athleteId = insAth.rows[0].id;
            } else {
                athleteId = athRes.rows[0].id;
            }

            if (replaceExisting) {
                await client.query('DELETE FROM student_classes WHERE CAST(student_id AS TEXT) = $1;', [String(athleteId)]);
            }

            let added = 0;
            for (const item of classes) {
                if (item.courseCode && item.courseName && item.classStart && item.classEnd) {
                    await client.query(
                        `INSERT INTO student_classes (student_id, course_code, course_name, class_start, class_end)
                         VALUES ($1, $2, $3, $4, $5);`,
                        [String(athleteId), item.courseCode.trim(), item.courseName.trim(), item.classStart, item.classEnd]
                    );
                    added++;
                }
            }
            await client.query('COMMIT');
            return res.status(201).json({ message: `Saved ${added} class session(s).`, count: added });
        } catch (dbErr) {
            await client.query('ROLLBACK');
            throw dbErr;
        } finally {
            client.release();
        }
    } catch (err) {
        console.error('Add classes error:', err.message);
        res.status(500).json({ error: 'Failed to save class schedule.' });
    }
});

app.delete('/student-classes/:id', authenticateToken, async (req, res) => {
    const classId = String(req.params.id);
    const { userId, role } = req.user;

    try {
        if (useLocalStore || !pool) {
            const store = loadLocalStore();
            const target = store.student_classes.find(c => String(c.id) === classId);
            if (!target) return res.status(404).json({ error: 'Class not found.' });
            if (role !== 'admin') {
                const ath = store.student_athletes.find(a => String(a.id) === String(target.student_id));
                if (!ath || String(ath.user_id) !== String(userId)) {
                    return res.status(403).json({ error: 'Not allowed to delete this class.' });
                }
            }
            store.student_classes = store.student_classes.filter(c => String(c.id) !== classId);
            saveLocalStore(store);
            return res.json({ message: 'Class removed.' });
        }

        if (role === 'admin') {
            await pool.query('DELETE FROM student_classes WHERE CAST(id AS TEXT) = $1;', [classId]);
            return res.json({ message: 'Class removed.' });
        }
        const del = await pool.query(
            `DELETE FROM student_classes sc
             USING student_athletes sa
             WHERE CAST(sc.student_id AS TEXT) = CAST(sa.id AS TEXT)
               AND CAST(sc.id AS TEXT) = $1
               AND CAST(sa.user_id AS TEXT) = $2
             RETURNING sc.id;`,
            [classId, String(userId)]
        );
        if (del.rows.length === 0) return res.status(403).json({ error: 'Not allowed to delete this class.' });
        res.json({ message: 'Class removed.' });
    } catch (err) {
        console.error('Delete class error:', err.message);
        res.status(500).json({ error: 'Failed to delete class.' });
    }
});

app.post('/obligations', authenticateToken, async (req, res) => {
    const { userId, role, teamName } = req.user;
    const { events } = req.body;

    const validationErr = validateScheduleBlocks(events, 'Obligation schedule');
    if (validationErr) return res.status(400).json({ error: validationErr });

    try {
        if (useLocalStore || !pool) {
            const store = loadLocalStore();
            const ath = store.student_athletes.find(a => String(a.user_id) === String(userId));
            let added = 0;
            for (const item of events) {
                if (item.title && item.classStart && item.classEnd) {
                    store.obligations.push({
                        id: crypto.randomUUID(),
                        user_id: userId,
                        student_id: ath ? ath.id : null,
                        team_name: ath?.team_name || teamName || null,
                        title: item.title.trim(),
                        category: item.category?.trim() || 'Other',
                        location: item.location?.trim() || null,
                        notes: item.notes?.trim() || null,
                        class_start: item.classStart,
                        class_end: item.classEnd
                    });
                    added++;
                }
            }
            saveLocalStore(store);
            return res.status(201).json({ message: `Saved ${added} obligation(s).`, count: added });
        }

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            let studentId = null;
            let effectiveTeam = teamName || null;
            if (role === 'student_athlete') {
                const athRes = await client.query(
                    'SELECT id, team_name FROM student_athletes WHERE CAST(user_id AS TEXT) = $1 LIMIT 1;',
                    [String(userId)]
                );
                if (athRes.rows[0]) {
                    studentId = String(athRes.rows[0].id);
                    effectiveTeam = athRes.rows[0].team_name || effectiveTeam;
                }
            }
            let added = 0;
            for (const item of events) {
                if (item.title && item.classStart && item.classEnd) {
                    await client.query(
                        `INSERT INTO obligations (user_id, student_id, team_name, title, category, location, notes, class_start, class_end)
                         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9);`,
                        [
                            String(userId),
                            studentId,
                            effectiveTeam,
                            item.title.trim(),
                            item.category?.trim() || 'Other',
                            item.location?.trim() || null,
                            item.notes?.trim() || null,
                            item.classStart,
                            item.classEnd
                        ]
                    );
                    added++;
                }
            }
            await client.query('COMMIT');
            return res.status(201).json({ message: `Saved ${added} obligation(s).`, count: added });
        } catch (dbErr) {
            await client.query('ROLLBACK');
            throw dbErr;
        } finally {
            client.release();
        }
    } catch (err) {
        console.error('Save obligations error:', err.message);
        res.status(500).json({ error: 'Failed to save obligations.' });
    }
});

app.delete('/obligations/:id', authenticateToken, async (req, res) => {
    const obId = String(req.params.id);
    const { userId, role } = req.user;
    try {
        if (useLocalStore || !pool) {
            const store = loadLocalStore();
            const target = store.obligations.find(o => String(o.id) === obId);
            if (!target) return res.status(404).json({ error: 'Obligation not found.' });
            if (role !== 'admin' && String(target.user_id) !== String(userId)) {
                return res.status(403).json({ error: 'Not allowed to delete this obligation.' });
            }
            store.obligations = store.obligations.filter(o => String(o.id) !== obId);
            saveLocalStore(store);
            return res.json({ message: 'Obligation removed.' });
        }

        if (role === 'admin') {
            await pool.query('DELETE FROM obligations WHERE CAST(id AS TEXT) = $1;', [obId]);
            return res.json({ message: 'Obligation removed.' });
        }
        const del = await pool.query(
            'DELETE FROM obligations WHERE CAST(id AS TEXT) = $1 AND CAST(user_id AS TEXT) = $2 RETURNING id;',
            [obId, String(userId)]
        );
        if (del.rows.length === 0) return res.status(403).json({ error: 'Not allowed to delete this obligation.' });
        res.json({ message: 'Obligation removed.' });
    } catch (err) {
        console.error('Delete obligation error:', err.message);
        res.status(500).json({ error: 'Failed to delete obligation.' });
    }
});

// =========================================================
// 7. COACH / ADMIN SPORT SCHEDULES (PRACTICES, GAMES, TEAM OBLIGATIONS)
// =========================================================
app.post('/sport-schedules', authenticateToken, async (req, res) => {
    const { userId, role, teamName: tokenTeam } = req.user;
    if (role !== 'coach' && role !== 'admin') {
        return res.status(403).json({ error: 'Only coaches and admins can add team schedules.' });
    }

    const { teamName, events } = req.body;
    const assignedTeam = (role === 'coach' ? (tokenTeam || teamName) : teamName) || 'Basketball';

    const validationErr = validateScheduleBlocks(events, 'Team schedule');
    if (validationErr) return res.status(400).json({ error: validationErr });

    try {
        if (useLocalStore || !pool) {
            const store = loadLocalStore();
            let added = 0;
            for (const item of events) {
                if (item.eventTitle && item.classStart && item.classEnd) {
                    store.sport_schedules.push({
                        id: crypto.randomUUID(),
                        coach_id: userId,
                        team_name: assignedTeam.trim(),
                        event_title: item.eventTitle.trim(),
                        class_start: item.classStart,
                        class_end: item.classEnd,
                        event_category: normalizeSportCategory(item.eventCategory),
                        opponent: item.opponent?.trim() || null,
                        location: item.location?.trim() || null,
                        home_away: item.homeAway?.trim() || null,
                        notes: item.notes?.trim() || null
                    });
                    added++;
                }
            }
            saveLocalStore(store);
            return res.status(201).json({ message: `Added ${added} team schedule item(s).`, count: added });
        }

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            let added = 0;
            for (const item of events) {
                if (item.eventTitle && item.classStart && item.classEnd) {
                    await client.query(
                        `INSERT INTO sport_schedules (coach_id, team_name, event_title, class_start, class_end, event_category, opponent, location, home_away, notes)
                         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10);`,
                        [
                            String(userId),
                            assignedTeam.trim(),
                            item.eventTitle.trim(),
                            item.classStart,
                            item.classEnd,
                            normalizeSportCategory(item.eventCategory),
                            item.opponent?.trim() || null,
                            item.location?.trim() || null,
                            item.homeAway?.trim() || null,
                            item.notes?.trim() || null
                        ]
                    );
                    added++;
                }
            }
            await client.query('COMMIT');
            return res.status(201).json({ message: `Added ${added} team schedule item(s).`, count: added });
        } catch (dbErr) {
            await client.query('ROLLBACK');
            throw dbErr;
        } finally {
            client.release();
        }
    } catch (err) {
        console.error('Error adding sport schedule:', err.message);
        return res.status(500).json({ error: 'Failed to save sport schedule.' });
    }
});

app.delete('/sport-schedules/:id', authenticateToken, async (req, res) => {
    const schedId = String(req.params.id);
    const { role, teamName } = req.user;
    if (role !== 'admin' && role !== 'coach') {
        return res.status(403).json({ error: 'Only coaches and admins can delete team events.' });
    }

    try {
        if (useLocalStore || !pool) {
            const store = loadLocalStore();
            const target = store.sport_schedules.find(s => String(s.id) === schedId);
            if (!target) return res.status(404).json({ error: 'Schedule event not found.' });
            if (role === 'coach' && normalizeTeam(target.team_name) !== normalizeTeam(teamName)) {
                return res.status(403).json({ error: 'Cannot delete another team\'s schedule.' });
            }
            store.sport_schedules = store.sport_schedules.filter(s => String(s.id) !== schedId);
            saveLocalStore(store);
            return res.json({ message: 'Team event removed.' });
        }

        if (role === 'admin') {
            await pool.query('DELETE FROM sport_schedules WHERE CAST(id AS TEXT) = $1;', [schedId]);
            return res.json({ message: 'Team event removed.' });
        }
        const del = await pool.query(
            'DELETE FROM sport_schedules WHERE CAST(id AS TEXT) = $1 AND LOWER(TRIM(team_name)) = LOWER(TRIM($2)) RETURNING id;',
            [schedId, teamName || '']
        );
        if (del.rows.length === 0) return res.status(403).json({ error: 'Not allowed to delete this event.' });
        res.json({ message: 'Team event removed.' });
    } catch (err) {
        console.error('Delete sport schedule error:', err.message);
        res.status(500).json({ error: 'Failed to delete schedule event.' });
    }
});

// =========================================================
// 8. CONFLICT DETECTION ENGINE (CDE) — ALL 4 EVENT LAYERS
// =========================================================
function runConflictDetectionEngine(ds, { userId, role, teamName, filterTeam, tzOffset }) {
    let effectiveTeam = teamName;
    if (role === 'student_athlete' && !effectiveTeam) {
        const me = ds.athletes.find(a => String(a.user_id) === String(userId));
        if (me) effectiveTeam = me.team_name;
    }

    let scopedAthletes = ds.athletes;
    if (role === 'student_athlete') {
        scopedAthletes = ds.athletes.filter(a => String(a.user_id) === String(userId));
    } else if (role === 'coach' && effectiveTeam) {
        scopedAthletes = ds.athletes.filter(a => normalizeTeam(a.team_name) === normalizeTeam(effectiveTeam));
    } else if (role === 'admin' && filterTeam && filterTeam !== 'ALL') {
        scopedAthletes = ds.athletes.filter(a => normalizeTeam(a.team_name) === normalizeTeam(filterTeam));
    }

    let scopedSports = ds.sports;
    if ((role === 'coach' || role === 'student_athlete') && effectiveTeam) {
        scopedSports = ds.sports.filter(s => normalizeTeam(s.team_name) === normalizeTeam(effectiveTeam));
    } else if (role === 'admin' && filterTeam && filterTeam !== 'ALL') {
        scopedSports = ds.sports.filter(s => normalizeTeam(s.team_name) === normalizeTeam(filterTeam));
    }

    const conflicts = [];
    const conflictingEventIds = new Set();
    const seenPairs = new Set();

    function addConflict(scopeLabel, team, day, evA, evB) {
        const pairKey = [evA.uid, evB.uid, scopeLabel, day].sort().join('|');
        if (seenPairs.has(pairKey)) return;
        seenPairs.add(pairKey);

        const overlapStart = Math.max(evA.startMin, evB.startMin);
        const overlapEnd = Math.min(evA.endMin, evB.endMin);

        const types = new Set([evA.type, evB.type]);
        let severity = 'Medium';
        if (types.has('game') && types.has('class')) severity = 'High';
        else if (types.has('class') && types.has('practice')) severity = 'High';
        else if (types.has('game') && types.has('practice')) severity = 'High';

        conflictingEventIds.add(evA.uid);
        conflictingEventIds.add(evB.uid);

        conflicts.push({
            id: pairKey,
            athleteName: scopeLabel,
            teamName: team,
            dayOfWeek: day,
            dayName: DAY_NAMES[day],
            shortDay: SHORT_DAYS[day],
            severity,
            overlapWindow: `${formatMinutes(overlapStart)} – ${formatMinutes(overlapEnd)}`,
            eventA: { uid: evA.uid, type: evA.type, title: evA.title, time: `${formatMinutes(evA.startMin)} – ${formatMinutes(evA.endMin)}` },
            eventB: { uid: evB.uid, type: evB.type, title: evB.title, time: `${formatMinutes(evB.startMin)} – ${formatMinutes(evB.endMin)}` }
        });
    }

    for (const ath of scopedAthletes) {
        const athName = `${ath.first_name} ${ath.last_name}`;
        const athTeam = ath.team_name || 'Basketball';
        const timeline = [];

        ds.classes
            .filter(c => String(c.student_id) === String(ath.id))
            .forEach(c => {
                const iv = extractInterval(c.class_start, c.class_end, tzOffset);
                if (iv) {
                    timeline.push({
                        uid: `class-${c.id}`,
                        type: 'class',
                        title: `${c.course_code}: ${c.course_name}`,
                        ...iv
                    });
                }
            });

        ds.obligations
            .filter(o => String(o.student_id) === String(ath.id) || String(o.user_id) === String(ath.user_id))
            .forEach(o => {
                const iv = extractInterval(o.class_start, o.class_end, tzOffset);
                if (iv) {
                    timeline.push({
                        uid: `obligation-${o.id}`,
                        type: 'obligation',
                        title: `${o.title}${o.category ? ` (${o.category})` : ''}`,
                        ...iv
                    });
                }
            });

        scopedSports
            .filter(s => normalizeTeam(s.team_name) === normalizeTeam(athTeam))
            .forEach(s => {
                const iv = extractInterval(s.class_start, s.class_end, tzOffset);
                if (iv) {
                    const cat = normalizeSportCategory(s.event_category);
                    timeline.push({
                        uid: `${cat}-${s.id}`,
                        type: cat,
                        title: cat === 'game' && s.opponent ? `${s.event_title} vs ${s.opponent}` : s.event_title,
                        ...iv
                    });
                }
            });

        for (let i = 0; i < timeline.length; i++) {
            for (let j = i + 1; j < timeline.length; j++) {
                const a = timeline[i];
                const b = timeline[j];
                if (a.day !== b.day) continue;
                if (a.startMin < b.endMin && a.endMin > b.startMin) {
                    const isBothTeam = a.type !== 'class' && !a.uid.startsWith('obligation-') &&
                                       b.type !== 'class' && !b.uid.startsWith('obligation-');
                    if (!isBothTeam) {
                        addConflict(athName, athTeam, a.day, a, b);
                    }
                }
            }
        }
    }

    const sportsByTeam = new Map();
    scopedSports.forEach(s => {
        const key = normalizeTeam(s.team_name);
        if (!sportsByTeam.has(key)) sportsByTeam.set(key, []);
        const iv = extractInterval(s.class_start, s.class_end, tzOffset);
        if (iv) {
            const cat = normalizeSportCategory(s.event_category);
            sportsByTeam.get(key).push({
                uid: `${cat}-${s.id}`,
                type: cat,
                teamName: s.team_name,
                title: cat === 'game' && s.opponent ? `${s.event_title} vs ${s.opponent}` : s.event_title,
                ...iv
            });
        }
    });

    for (const [, teamEvents] of sportsByTeam.entries()) {
        for (let i = 0; i < teamEvents.length; i++) {
            for (let j = i + 1; j < teamEvents.length; j++) {
                const a = teamEvents[i];
                const b = teamEvents[j];
                if (a.day !== b.day) continue;
                if (a.startMin < b.endMin && a.endMin > b.startMin) {
                    addConflict(`${a.teamName} Team`, a.teamName, a.day, a, b);
                }
            }
        }
    }

    conflicts.sort((a, b) => {
        const sevRank = { High: 0, Medium: 1, Low: 2 };
        return (sevRank[a.severity] - sevRank[b.severity]) || (a.dayOfWeek - b.dayOfWeek);
    });

    return {
        conflicts,
        conflictingEventIds: [...conflictingEventIds]
    };
}

app.get('/conflicts', authenticateToken, async (req, res) => {
    const { userId, role, teamName } = req.user;
    const filterTeam = req.query.teamName || 'ALL';
    const tzOffset = Number.isFinite(Number(req.query.tzOffset)) ? Number(req.query.tzOffset) : 300;

    try {
        const ds = await fetchDomainDataset();
        const result = runConflictDetectionEngine(ds, { userId, role, teamName, filterTeam, tzOffset });
        res.json(result);
    } catch (err) {
        console.error('Conflict detection error:', err.message);
        res.status(500).json({ error: 'Failed to run conflict detection engine.' });
    }
});

// =========================================================
// 9. AUTOMATED TEAM MEETING AVAILABILITY CHECKER (WITH %)
// =========================================================
app.get('/team-availability', authenticateToken, async (req, res) => {
    const { role, teamName: tokenTeam } = req.user;
    if (role !== 'coach' && role !== 'admin') {
        return res.status(403).json({ error: 'Only coaches and admins can check team meeting availability.' });
    }

    const requestedTeam = role === 'admin' ? (req.query.teamName || 'ALL') : (tokenTeam || 'Basketball');
    const duration = Math.min(Math.max(parseInt(req.query.duration, 10) || 60, 30), 240);
    const includeTeamEvents = req.query.includeTeamEvents === 'true';
    const tzOffset = Number.isFinite(Number(req.query.tzOffset)) ? Number(req.query.tzOffset) : 300;

    try {
        const ds = await fetchDomainDataset();
        const targetAthletes = requestedTeam === 'ALL'
            ? ds.athletes
            : ds.athletes.filter(a => normalizeTeam(a.team_name) === normalizeTeam(requestedTeam));

        const totalAthletes = targetAthletes.length;
        if (totalAthletes === 0) {
            return res.json({
                teamName: requestedTeam,
                totalAthletes: 0,
                durationMinutes: duration,
                bestWindows: [],
                byDay: []
            });
        }

        const busyByAthlete = targetAthletes.map(ath => {
            const intervals = [];
            ds.classes
                .filter(c => String(c.student_id) === String(ath.id))
                .forEach(c => {
                    const iv = extractInterval(c.class_start, c.class_end, tzOffset);
                    if (iv) intervals.push({ ...iv, reason: `${c.course_code}` });
                });

            ds.obligations
                .filter(o => String(o.student_id) === String(ath.id) || String(o.user_id) === String(ath.user_id))
                .forEach(o => {
                    const iv = extractInterval(o.class_start, o.class_end, tzOffset);
                    if (iv) intervals.push({ ...iv, reason: o.title });
                });

            if (includeTeamEvents) {
                ds.sports
                    .filter(s => normalizeTeam(s.team_name) === normalizeTeam(ath.team_name))
                    .forEach(s => {
                        const iv = extractInterval(s.class_start, s.class_end, tzOffset);
                        if (iv) intervals.push({ ...iv, reason: s.event_title });
                    });
            }

            return {
                id: ath.id,
                name: `${ath.first_name} ${ath.last_name}`,
                team: ath.team_name,
                intervals
            };
        });

        const evalDays = [1, 2, 3, 4, 5, 6, 0];
        const allWindows = [];
        const byDay = [];

        for (const day of evalDays) {
            const rawSlots = [];
            for (let startMin = 480; startMin + duration <= 1200; startMin += 30) {
                const endMin = startMin + duration;
                const busyAthletes = [];

                for (const ath of busyByAthlete) {
                    const clash = ath.intervals.find(iv => iv.day === day && iv.startMin < endMin && iv.endMin > startMin);
                    if (clash) {
                        busyAthletes.push({ name: ath.name, reason: clash.reason });
                    }
                }

                const availableCount = totalAthletes - busyAthletes.length;
                const pct = Math.round((availableCount / totalAthletes) * 100);
                rawSlots.push({
                    day,
                    dayName: DAY_NAMES[day],
                    shortDay: SHORT_DAYS[day],
                    startMin,
                    endMin,
                    availableCount,
                    totalAthletes,
                    availabilityPct: pct,
                    busyAthletes,
                    busyKey: busyAthletes.map(b => b.name).sort().join(',')
                });
            }

            const merged = [];
            for (const slot of rawSlots) {
                const prev = merged[merged.length - 1];
                if (prev && prev.busyKey === slot.busyKey && prev.availabilityPct === slot.availabilityPct && slot.startMin <= prev.endMin) {
                    prev.endMin = Math.max(prev.endMin, slot.endMin);
                } else {
                    merged.push({ ...slot });
                }
            }

            const formattedDayWindows = merged.map(w => ({
                dayOfWeek: w.day,
                dayName: w.dayName,
                shortDay: w.shortDay,
                startMin: w.startMin,
                endMin: w.endMin,
                timeRange: `${formatMinutes(w.startMin)} – ${formatMinutes(w.endMin)}`,
                availableCount: w.availableCount,
                totalAthletes: w.totalAthletes,
                availabilityPct: w.availabilityPct,
                busyAthletes: w.busyAthletes
            }));

            byDay.push({
                dayOfWeek: day,
                dayName: DAY_NAMES[day],
                shortDay: SHORT_DAYS[day],
                bestPct: Math.max(...formattedDayWindows.map(w => w.availabilityPct), 0),
                windows: formattedDayWindows
            });

            allWindows.push(...formattedDayWindows);
        }

        const weekdayFirst = allWindows
            .filter(w => w.dayOfWeek >= 1 && w.dayOfWeek <= 5)
            .sort((a, b) =>
                (b.availabilityPct - a.availabilityPct) ||
                ((b.endMin - b.startMin) - (a.endMin - a.startMin)) ||
                (a.dayOfWeek - b.dayOfWeek)
            );

        res.json({
            teamName: requestedTeam,
            totalAthletes,
            durationMinutes: duration,
            bestWindows: weekdayFirst.slice(0, 10),
            byDay
        });
    } catch (err) {
        console.error('Team availability error:', err.message);
        res.status(500).json({ error: 'Failed to calculate team availability.' });
    }
});

// =========================================================
// 10. FACILITY UTILIZATION & SUMMARY REPORT
// =========================================================
app.get('/facility-utilization', authenticateToken, async (req, res) => {
    const { userId, role, teamName } = req.user;
    if (role !== 'admin' && role !== 'coach') {
        return res.status(403).json({ error: 'Unauthorized for utilization reports.' });
    }
    const tzOffset = Number.isFinite(Number(req.query.tzOffset)) ? Number(req.query.tzOffset) : 300;
    const filterTeam = req.query.teamName || 'ALL';

    try {
        const ds = await fetchDomainDataset();
        let sports = ds.sports;
        if (role === 'coach' && teamName) {
            sports = sports.filter(s => normalizeTeam(s.team_name) === normalizeTeam(teamName));
        } else if (role === 'admin' && filterTeam !== 'ALL') {
            sports = sports.filter(s => normalizeTeam(s.team_name) === normalizeTeam(filterTeam));
        }

        const teamMap = {};
        sports.forEach(s => {
            const tName = s.team_name || 'Basketball';
            const cat = normalizeSportCategory(s.event_category);
            if (!teamMap[tName]) {
                teamMap[tName] = { team_name: tName, total_sessions: 0, practices: 0, games: 0, obligations: 0, total_hours: 0, days: new Set() };
            }
            const dur = Math.max((new Date(s.class_end) - new Date(s.class_start)) / 3600000, 0);
            teamMap[tName].total_sessions += 1;
            if (cat === 'game') teamMap[tName].games += 1;
            else if (cat === 'obligation') teamMap[tName].obligations += 1;
            else teamMap[tName].practices += 1;
            teamMap[tName].total_hours += dur;
            const iv = extractInterval(s.class_start, s.class_end, tzOffset);
            if (iv) teamMap[tName].days.add(iv.day);
        });

        const utilizationByTeam = Object.values(teamMap)
            .map(t => ({
                team_name: t.team_name,
                total_sessions: t.total_sessions,
                practices: t.practices,
                games: t.games,
                obligations: t.obligations,
                total_hours: Number(t.total_hours.toFixed(2)),
                active_days: t.days.size
            }))
            .sort((a, b) => b.total_hours - a.total_hours);

        const cde = runConflictDetectionEngine(ds, { userId, role, teamName, filterTeam, tzOffset });

        res.json({
            utilizationByTeam,
            conflicts: cde.conflicts,
            conflictingEventIds: cde.conflictingEventIds
        });
    } catch (err) {
        console.error('Utilization report error:', err.message);
        res.status(500).json({ error: 'Failed to generate facility utilization report.' });
    }
});

// =========================================================
// 11. UNIFIED SCHEDULE RETRIEVAL (CLASSES, PRACTICES, GAMES, OBLIGATIONS)
// =========================================================
app.get('/all-classes', authenticateToken, async (req, res) => {
    const { userId, role, teamName } = req.user;

    try {
        const ds = await fetchDomainDataset();

        let effectiveTeam = teamName;
        if (role === 'student_athlete' && !effectiveTeam) {
            const myProfile = ds.athletes.find(sa => String(sa.user_id) === String(userId));
            if (myProfile) effectiveTeam = myProfile.team_name;
        }

        let allowedAthletes = ds.athletes;
        if (role === 'student_athlete') {
            allowedAthletes = ds.athletes.filter(sa => String(sa.user_id) === String(userId));
        } else if (role === 'coach' && effectiveTeam) {
            allowedAthletes = ds.athletes.filter(sa => normalizeTeam(sa.team_name) === normalizeTeam(effectiveTeam));
        }

        const athleteById = new Map(allowedAthletes.map(a => [String(a.id), a]));
        const allowedUserIds = new Set(allowedAthletes.map(a => String(a.user_id)));

        const classRecords = ds.classes
            .filter(sc => athleteById.has(String(sc.student_id)))
            .map(sc => {
                const ath = athleteById.get(String(sc.student_id));
                return {
                    id: sc.id,
                    uid: `class-${sc.id}`,
                    student_id: sc.student_id,
                    user_id: ath.user_id,
                    course_code: sc.course_code,
                    course_name: sc.course_name,
                    class_start: sc.class_start,
                    class_end: sc.class_end,
                    first_name: ath.first_name,
                    last_name: ath.last_name,
                    jersey_number: ath.jersey_number,
                    team_name: ath.team_name || 'Basketball',
                    event_type: 'class'
                };
            });

        let sportRecords = ds.sports;
        if ((role === 'coach' || role === 'student_athlete') && effectiveTeam) {
            sportRecords = ds.sports.filter(sp => normalizeTeam(sp.team_name) === normalizeTeam(effectiveTeam));
        }

        const formattedSports = sportRecords.map(sp => {
            const cat = normalizeSportCategory(sp.event_category);
            return {
                id: sp.id,
                uid: `${cat}-${sp.id}`,
                student_id: null,
                user_id: sp.coach_id,
                course_code: cat.toUpperCase(),
                course_name: sp.event_title,
                class_start: sp.class_start,
                class_end: sp.class_end,
                first_name: sp.team_name || 'Team',
                last_name: cat === 'game' ? 'Game' : (cat === 'obligation' ? 'Obligation' : 'Practice'),
                team_name: sp.team_name || 'Basketball',
                event_type: cat,
                event_scope: 'team',
                opponent: sp.opponent || null,
                location: sp.location || null,
                home_away: sp.home_away || null,
                notes: sp.notes || null
            };
        });

        const obligationRecords = ds.obligations
            .filter(o => {
                if (role === 'admin') return true;
                if (role === 'student_athlete') return String(o.user_id) === String(userId);
                if (role === 'coach') {
                    return allowedUserIds.has(String(o.user_id)) ||
                           (effectiveTeam && normalizeTeam(o.team_name) === normalizeTeam(effectiveTeam));
                }
                return false;
            })
            .map(o => {
                const ath = ds.athletes.find(a => String(a.id) === String(o.student_id) || String(a.user_id) === String(o.user_id));
                return {
                    id: o.id,
                    uid: `obligation-${o.id}`,
                    student_id: o.student_id,
                    user_id: o.user_id,
                    course_code: o.category || 'OBLIGATION',
                    course_name: o.title,
                    class_start: o.class_start,
                    class_end: o.class_end,
                    first_name: ath ? ath.first_name : 'Personal',
                    last_name: ath ? ath.last_name : 'Obligation',
                    team_name: ath?.team_name || o.team_name || 'Basketball',
                    event_type: 'obligation',
                    event_scope: 'personal',
                    location: o.location || null,
                    notes: o.notes || null
                };
            });

        res.json([...classRecords, ...formattedSports, ...obligationRecords]);
    } catch (err) {
        console.error('Error fetching schedules:', err.message);
        res.status(500).json({ error: 'Failed to retrieve schedules' });
    }
});

initDatabase().then(() => {
    app.listen(PORT, () => {
        console.log(`SAIS Backend Server running on http://localhost:${PORT}`);
    });
});
