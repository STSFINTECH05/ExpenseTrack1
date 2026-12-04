const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const app = require('../server');
const pool = require('../db');
const http = require('http');
const { assertTestDatabase, createRandomArgon2Hash } = require('./testDbGuard');

async function cleanTestUsers() {
  const res = await pool.query(
    "SELECT id FROM users WHERE email IN ('usera@test.com', 'userb@test.com', 'userc@test.com', 'legacy_plain@test.com', 'deactivated_user@test.com')"
  );
  for (const row of res.rows) {
    await pool.query("DELETE FROM user_sessions WHERE (sess->>'userId') = $1::text", [String(row.id)]);
    await pool.query('DELETE FROM payments WHERE user_id = $1', [row.id]);
    await pool.query('DELETE FROM segregation WHERE user_id = $1', [row.id]);
    await pool.query('DELETE FROM finance_records WHERE user_id = $1', [row.id]);
    await pool.query('DELETE FROM goal_wallets WHERE user_id = $1', [row.id]);
    await pool.query('DELETE FROM wallets WHERE user_id = $1', [row.id]);
    await pool.query('DELETE FROM users WHERE id = $1', [row.id]);
  }
}

async function runTests() {
  await assertTestDatabase(pool);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  console.log('Test server running on port:', port);

  class TestAgent {
    constructor(name) {
      this.name = name;
      this.cookie = '';
      this.csrfToken = '';
      this.user = null;
    }

    async req(reqPath, options = {}) {
      const opts = { ...options };
      const method = (opts.method || 'GET').toUpperCase();
      if (
        ['POST', 'PUT', 'DELETE', 'PATCH'].includes(method) &&
        !this.csrfToken &&
        !opts.skipCsrf &&
        reqPath !== '/api/auth/csrf' &&
        reqPath !== '/api/auth/login' &&
        reqPath !== '/api/auth/register'
      ) {
        const csrfRes = await fetch(baseUrl + '/api/auth/csrf', {
          headers: this.cookie ? { Cookie: this.cookie } : {},
        });
        const csrfSetCookie = csrfRes.headers.get('set-cookie');
        if (csrfSetCookie) {
          this.cookie = csrfSetCookie.split(';')[0];
        }
        const csrfJson = await csrfRes.json().catch(() => null);
        if (csrfJson && csrfJson.csrfToken) {
          this.csrfToken = csrfJson.csrfToken;
        }
      }

      const headers = { ...(opts.headers || {}) };
      if (this.cookie) headers['Cookie'] = this.cookie;
      if (this.csrfToken && ['POST', 'PUT', 'DELETE', 'PATCH'].includes(method) && !opts.skipCsrf) {
        headers['X-CSRF-Token'] = this.csrfToken;
      }
      if (opts.body && typeof opts.body === 'object') {
        headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(opts.body);
      }
      const res = await fetch(baseUrl + reqPath, { ...opts, headers });
      const setCookie = res.headers.get('set-cookie');
      if (setCookie) {
        this.cookie = setCookie.split(';')[0];
      }
      let json = null;
      try {
        json = await res.json();
      } catch (e) {}
      if (json && json.csrfToken) {
        this.csrfToken = json.csrfToken;
      }
      return { status: res.status, body: json };
    }
  }

  let tempNullSegId = null;
  let tempNullFinId = null;

  try {
    await cleanTestUsers();

    console.log('\n--- TEST 1: Unauthenticated financial API requests return 401 (and missing CSRF returns 403) ---');
    const rawAnon = new TestAgent('RawAnonymous');
    const csrfBlock = await rawAnon.req('/api/segregation', { method: 'POST', skipCsrf: true, body: { name: 'Hack' } });
    if (csrfBlock.status !== 403) {
      throw new Error(`Expected 403 for missing CSRF on POST /api/segregation, got ${csrfBlock.status}`);
    }

    const anon = new TestAgent('Anonymous');
    const unauthEndpoints = [
      ['GET', '/api/payments'],
      ['POST', '/api/payments'],
      ['GET', '/api/segregation'],
      ['POST', '/api/segregation'],
      ['PUT', '/api/segregation/1'],
      ['DELETE', '/api/segregation/1'],
      ['GET', '/api/wallets'],
      ['POST', '/api/wallets'],
      ['POST', '/api/wallets/1/add-cash'],
      ['DELETE', '/api/wallets/1'],
      ['GET', '/api/goal-wallets'],
      ['GET', '/api/finance-records'],
      ['POST', '/api/finance-records'],
      ['GET', '/api/splits/groups'],
      ['GET', '/api/dashboard/summary'],
    ];

    for (const [method, epPath] of unauthEndpoints) {
      const res = await anon.req(epPath, { method });
      if (res.status !== 401) {
        throw new Error(`Expected 401 for unauthenticated ${method} ${epPath}, got ${res.status}`);
      }
    }
    console.log(`✅ PASS: Missing CSRF returned 403 and all ${unauthEndpoints.length} unauthenticated financial requests strictly returned 401!`);

    console.log('\n--- Public Health Check remains 200 ---');
    const health = await anon.req('/api/health');
    if (health.status !== 200 || health.body.status !== 'healthy') {
      throw new Error('Health check failed: ' + JSON.stringify(health));
    }
    console.log('✅ PASS: /api/health returned 200 Healthy!');

    console.log('\n--- TEST 2: Register User A ---');
    const userA = new TestAgent('User A');
    const regA = await userA.req('/api/auth/register', {
      method: 'POST',
      body: { name: 'User A', email: 'usera@test.com', password: 'TestPassword123!' },
    });
    if (regA.status !== 201 || !regA.body.user.id) {
      throw new Error('Registration failed for User A: ' + JSON.stringify(regA));
    }
    userA.user = regA.body.user;
    userA.csrfToken = regA.body.csrfToken;
    console.log('✅ PASS: User A registered with INTEGER ID:', userA.user.id);

    // Verify removed broken routes return 404 even when authenticated
    for (const removedRoute of ['/api/transactions', '/api/categories', '/api/accounts', '/api/budgets']) {
      const removedRes = await userA.req(removedRoute);
      if (removedRes.status !== 404) {
        throw new Error(`Expected 404 for removed route ${removedRoute}, got ${removedRes.status}`);
      }
    }
    console.log('✅ PASS: Removed legacy routes (/api/transactions, /api/categories, /api/accounts, /api/budgets) return 404!');

    console.log('\n--- TEST 3: User A creates records with spoofed user_id in body/headers ---');
    const payA = await userA.req('/api/payments', {
      method: 'POST',
      body: { title: 'User A Payment', amount: 500, user_id: 999999, userId: 999999 },
      headers: { 'X-User-Id': '999999' },
    });
    if (payA.status !== 201 || payA.body.data.user_id !== userA.user.id) {
      throw new Error('User ID spoofing was not blocked: ' + JSON.stringify(payA));
    }

    const segA = await userA.req('/api/segregation', {
      method: 'POST',
      body: { type: 'additional_expense', name: 'User A Expense', amount: 120, category: 'Utilities & Bills', user_id: 999999 },
    });
    if (segA.status !== 201 || segA.body.data.user_id !== userA.user.id) {
      throw new Error('Segregation user ID spoofing failed: ' + JSON.stringify(segA));
    }

    const walA = await userA.req('/api/wallets', {
      method: 'POST',
      body: { name: 'User A Laptop Goal', target_amount: 50000, user_id: 999999 },
    });
    if (walA.status !== 201 || walA.body.data.user_id !== userA.user.id) {
      throw new Error('Wallet user ID spoofing failed: ' + JSON.stringify(walA));
    }
    console.log('✅ PASS: User A records created and strictly bound to User A ID (spoofed user_id 999999 was completely ignored)!');

    console.log('\n--- TEST 4: Register User B ---');
    const userB = new TestAgent('User B');
    const regB = await userB.req('/api/auth/register', {
      method: 'POST',
      body: { name: 'User B', email: 'userb@test.com', password: 'TestPassword123!' },
    });
    if (regB.status !== 201 || !regB.body.user.id) {
      throw new Error('Registration failed for User B: ' + JSON.stringify(regB));
    }
    userB.user = regB.body.user;
    userB.csrfToken = regB.body.csrfToken;
    console.log('✅ PASS: User B registered with INTEGER ID:', userB.user.id);

    console.log('\n--- TEST 5: Verify User B CANNOT see User A records ---');
    const bPayments = await userB.req('/api/payments');
    if (bPayments.body.data.length !== 0) {
      throw new Error('Data leak! User B saw payments: ' + JSON.stringify(bPayments));
    }
    const bSeg = await userB.req('/api/segregation');
    if (bSeg.body.data.length !== 0) {
      throw new Error('Data leak! User B saw segregation: ' + JSON.stringify(bSeg));
    }
    const bFin = await userB.req('/api/finance-records');
    if (bFin.body.data.length !== 0) {
      throw new Error('Data leak! User B saw finance_records: ' + JSON.stringify(bFin));
    }
    const bWal = await userB.req('/api/wallets');
    if (bWal.body.data.length !== 0) {
      throw new Error('Data leak! User B saw wallets: ' + JSON.stringify(bWal));
    }
    console.log('✅ PASS: User B sees 0 records across all endpoints. Absolute data isolation verified!');

    console.log('\n--- TEST 6: User B creates their own records ---');
    await userB.req('/api/payments', {
      method: 'POST',
      body: { title: 'User B Payment', amount: 300 },
    });
    const segB = await userB.req('/api/segregation', {
      method: 'POST',
      body: { type: 'additional_income', name: 'User B Freelance', amount: 8000, category: 'Consulting' },
    });
    const walB = await userB.req('/api/wallets', {
      method: 'POST',
      body: { name: 'User B Vacation', target_amount: 25000 },
    });
    console.log('✅ PASS: User B successfully created their own records!');

    console.log('\n--- TEST 7: User A cannot see, update, or delete User B records ---');
    const aUpdateB = await userA.req(`/api/segregation/${segB.body.data.id}`, {
      method: 'PUT',
      body: { name: 'Hacked', amount: 999 },
    });
    if (aUpdateB.status !== 404) {
      throw new Error('Security breach! User A update on User B returned ' + aUpdateB.status);
    }

    const aDeleteB = await userA.req(`/api/segregation/${segB.body.data.id}`, {
      method: 'DELETE',
    });
    if (aDeleteB.status !== 404) {
      throw new Error('Security breach! User A delete on User B returned ' + aDeleteB.status);
    }

    const aAddCashB = await userA.req(`/api/wallets/${walB.body.data.id}/add-cash`, {
      method: 'POST',
      body: { amount: 100 },
    });
    if (aAddCashB.status !== 404) {
      throw new Error('Security breach! User A add-cash on User B wallet returned ' + aAddCashB.status);
    }

    const aDeleteWalB = await userA.req(`/api/wallets/${walB.body.data.id}`, {
      method: 'DELETE',
    });
    if (aDeleteWalB.status !== 404) {
      throw new Error('Security breach! User A delete on User B wallet returned ' + aDeleteWalB.status);
    }
    console.log('✅ PASS: Cross-tenant updates and deletes strictly blocked with 404 Not Found!');

    console.log('\n--- TEST 8: User A still accesses their own records intact ---');
    const aCheckPay = await userA.req('/api/payments');
    if (aCheckPay.body.data.length !== 1 || aCheckPay.body.data[0].id !== payA.body.data.id) {
      throw new Error('User A could not retrieve payment: ' + JSON.stringify(aCheckPay));
    }
    const aCheckSeg = await userA.req('/api/segregation');
    if (aCheckSeg.body.data.length !== 1 || aCheckSeg.body.data[0].id !== segA.body.data.id) {
      throw new Error('User A could not retrieve segregation: ' + JSON.stringify(aCheckSeg));
    }
    const aCheckWal = await userA.req('/api/wallets');
    if (aCheckWal.body.data.length !== 1 || aCheckWal.body.data[0].id !== walA.body.data.id) {
      throw new Error('User A could not retrieve wallet: ' + JSON.stringify(aCheckWal));
    }
    console.log('✅ PASS: User A retrieves only their records!');

    console.log('\n--- TEST 9: Multi-user login & segregation category isolation (User C) ---');
    const userC = new TestAgent('User C');
    const regC = await userC.req('/api/auth/register', {
      method: 'POST',
      body: { name: 'User C', email: 'userc@test.com', password: 'StrongPasswordC123!' },
    });
    if (regC.status !== 201 || !regC.body.user.id) {
      throw new Error('Registration failed for User C: ' + JSON.stringify(regC));
    }
    userC.user = regC.body.user;
    await userC.req('/api/auth/logout', { method: 'POST', body: {} });

    const userCLogin = new TestAgent('User C Re-login');
    const loginC = await userCLogin.req('/api/auth/login', {
      method: 'POST',
      body: { email: 'userc@test.com', password: 'StrongPasswordC123!' },
    });
    if (loginC.status !== 200 || loginC.body.user.id !== userC.user.id) {
      throw new Error('User C login failed: ' + JSON.stringify(loginC));
    }

    const cItems = [
      { type: 'fixed_income', name: 'Monthly Retainer', amount: 50000, category: 'Retainer' },
      { type: 'fixed_expense', name: 'Office Lease', amount: 15000, category: 'Office Rent' },
      { type: 'additional_expense', name: 'Cloud Hosting', amount: 2500, category: 'Infrastructure & Cloud' },
    ];
    for (const item of cItems) {
      const cr = await userCLogin.req('/api/segregation', { method: 'POST', body: item });
      if (cr.status !== 201 || cr.body.data.user_id !== userC.user.id) {
        throw new Error('Failed to create User C segregation item: ' + JSON.stringify(cr));
      }
    }

    const cSeg = await userCLogin.req('/api/segregation');
    if (cSeg.body.data.length !== 3) {
      throw new Error(`Expected 3 segregation entries for User C, got ${cSeg.body.data.length}`);
    }
    const cHasAB = cSeg.body.data.some((r) => r.name.includes('User A') || r.name.includes('User B'));
    if (cHasAB) {
      throw new Error('Data leak! User C saw User A or User B segregation entries!');
    }
    console.log('✅ PASS: User C login and segregation category isolation verified!');

    console.log('\n--- TEST 10: Verify unowned records (user_id = NULL) are NEVER leaked ---');
    const nullSegInsert = await pool.query(
      `INSERT INTO segregation (type, name, description, date, category, amount, schedule, user_id)
       VALUES ('additional_expense', 'Test Expense', 'Unowned legacy row', '2026-11-01', 'General', 999, 'One-time', NULL)
       RETURNING id;`
    );
    tempNullSegId = nullSegInsert.rows[0].id;

    const nullFinInsert = await pool.query(
      `INSERT INTO finance_records (type, name, description, date, category, amount, schedule, user_id)
       VALUES ('additional_expense', 'Test Expense', 'Unowned legacy row', '2026-11-01', 'General', 999, 'One-time', NULL)
       RETURNING id;`
    );
    tempNullFinId = nullFinInsert.rows[0].id;

    for (const [label, agent] of [['User A', userA], ['User B', userB], ['User C', userCLogin]]) {
      const segRes = await agent.req('/api/segregation');
      const finRes = await agent.req('/api/finance-records');
      if (segRes.body.data.some((r) => r.id === tempNullSegId || r.name === 'Test Expense')) {
        throw new Error(`Data leak! Unowned Test Expense (segregation) leaked to ${label}!`);
      }
      if (finRes.body.data.some((r) => r.id === tempNullFinId || r.name === 'Test Expense')) {
        throw new Error(`Data leak! Unowned Test Expense (finance_records) leaked to ${label}!`);
      }
    }
    console.log('✅ PASS: Unowned records (user_id = NULL) are preserved and never leaked to any user!');

    console.log('\n--- TEST 11: Dashboard summary multi-tenant isolation ---');
    const aSummary = await userA.req('/api/dashboard/summary');
    if (aSummary.status !== 200 || aSummary.body.data.totalExpense !== 120 || aSummary.body.data.totalIncome !== 0) {
      throw new Error('User A summary incorrect: ' + JSON.stringify(aSummary));
    }
    const bSummary = await userB.req('/api/dashboard/summary');
    if (bSummary.status !== 200 || bSummary.body.data.totalIncome !== 8000 || bSummary.body.data.totalExpense !== 0) {
      throw new Error('User B summary incorrect: ' + JSON.stringify(bSummary));
    }
    const cSummary = await userCLogin.req('/api/dashboard/summary');
    if (cSummary.status !== 200 || cSummary.body.data.totalIncome !== 50000 || cSummary.body.data.totalExpense !== 17500) {
      throw new Error('User C summary incorrect: ' + JSON.stringify(cSummary));
    }
    console.log('✅ PASS: Dashboard summary endpoints are strictly multi-user isolated!');

    console.log('\n--- TEST 12: Non-argon2 stored password_hash rejected on login and change-password ---');
    const legacyStoredValue = 'LegacyPlainValue123!';
    const legacyInsert = await pool.query(
      `INSERT INTO users (name, full_name, email, password_hash, is_active)
       VALUES ('Legacy Plain User', 'Legacy Plain User', 'legacy_plain@test.com', $1, TRUE)
       RETURNING id`,
      [legacyStoredValue]
    );
    const legacyUserId = legacyInsert.rows[0].id;

    const legacyAgent = new TestAgent('LegacyPlain');
    const legacyLogin = await legacyAgent.req('/api/auth/login', {
      method: 'POST',
      body: { email: 'legacy_plain@test.com', password: legacyStoredValue },
    });
    if (legacyLogin.status !== 401) {
      throw new Error(`Expected 401 when logging in with non-argon2 stored hash, got ${legacyLogin.status}`);
    }
    const legacyHashCheck = await pool.query('SELECT password_hash FROM users WHERE id = $1', [legacyUserId]);
    if (legacyHashCheck.rows[0].password_hash !== legacyStoredValue) {
      throw new Error('Non-argon2 password_hash was unexpectedly mutated/upgraded during rejected login');
    }

    // Even if a session existed for a non-argon2 user, /change-password must reject non-argon2 verification
    const tempArgonHash = await createRandomArgon2Hash();
    await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [tempArgonHash, legacyUserId]);
    // Verify change-password rejects non-argon2 when DB has non-argon2: register real user, swap DB hash to legacy string, attempt change-password
    const chgUser = new TestAgent('ChgNonArgon');
    await pool.query('DELETE FROM users WHERE id = $1', [legacyUserId]);
    const chgReg = await chgUser.req('/api/auth/register', {
      method: 'POST',
      body: { name: 'Legacy Plain User', email: 'legacy_plain@test.com', password: 'InitialStrongPass123!' },
    });
    if (chgReg.status !== 201) {
      throw new Error('Failed to register change-password test user');
    }
    await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [legacyStoredValue, chgReg.body.user.id]);
    const chgRes = await chgUser.req('/api/auth/change-password', {
      method: 'POST',
      body: {
        currentPassword: legacyStoredValue,
        newPassword: 'BrandNewStrongPassword123!',
        confirmPassword: 'BrandNewStrongPassword123!',
      },
    });
    if (chgRes.status !== 401) {
      throw new Error(`Expected 401 on change-password with non-argon2 stored value, got ${chgRes.status}`);
    }
    console.log('✅ PASS: Non-argon2 stored values rejected on both /login and /change-password!');

    console.log('\n--- TEST 13: Deactivated accounts rejected on login and existing sessions invalidated ---');
    const deactUser = new TestAgent('DeactivatedUser');
    const deactPassword = 'ValidStrongPassword123!';
    const deactReg = await deactUser.req('/api/auth/register', {
      method: 'POST',
      body: { name: 'Deactivated User', email: 'deactivated_user@test.com', password: deactPassword },
    });
    if (deactReg.status !== 201) {
      throw new Error('Failed to register deactivated test user');
    }
    const deactId = deactReg.body.user.id;
    const preDeactMe = await deactUser.req('/api/auth/me');
    if (preDeactMe.status !== 200) {
      throw new Error(`Expected 200 before deactivation, got ${preDeactMe.status}`);
    }

    // Deactivate account while session cookie is still active
    await pool.query('UPDATE users SET is_active = FALSE WHERE id = $1', [deactId]);

    const postDeactMe = await deactUser.req('/api/auth/me');
    if (postDeactMe.status !== 401) {
      throw new Error(`Expected 401 on /api/auth/me for deactivated user session, got ${postDeactMe.status}`);
    }
    const postDeactSeg = await deactUser.req('/api/segregation');
    if (postDeactSeg.status !== 401) {
      throw new Error(`Expected 401 on /api/segregation for deactivated user session, got ${postDeactSeg.status}`);
    }
    const deactLoginAgent = new TestAgent('DeactivatedLogin');
    const deactLogin = await deactLoginAgent.req('/api/auth/login', {
      method: 'POST',
      body: { email: 'deactivated_user@test.com', password: deactPassword },
    });
    if (deactLogin.status !== 401) {
      throw new Error(`Expected 401 on /api/auth/login for deactivated account, got ${deactLogin.status}`);
    }
    console.log('✅ PASS: Deactivated accounts strictly rejected on login and active sessions invalidated with 401!');

    console.log('\n========================================================');
    console.log('🎉 ALL 13 PHASES OF MULTI-USER ISOLATION & AUTH TESTS PASSED 100%!');
    console.log('========================================================\n');
  } finally {
    console.log('Cleaning up test accounts...');
    if (tempNullSegId) {
      await pool.query('DELETE FROM segregation WHERE id = $1 AND user_id IS NULL', [tempNullSegId]).catch(() => {});
    }
    if (tempNullFinId) {
      await pool.query('DELETE FROM finance_records WHERE id = $1 AND user_id IS NULL', [tempNullFinId]).catch(() => {});
    }
    await cleanTestUsers();
    server.close();
    await pool.end();
    console.log('Clean up complete. Server stopped.');
  }
}

runTests().catch((err) => {
  console.error('TEST RUNNER FAILED:', err);
  process.exit(1);
});
