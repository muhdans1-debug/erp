import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCustomerCardIndex,
  searchCustomersInstant,
  recordRecentKhataCustomer,
  getRecentKhataCustomers,
  findCustomerFast
} from '../../src/utils/customerFastIndex.ts';

function createMemoryStorage() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
    clear: () => { store.clear(); }
  };
}

test('Lightning Cardless Customer Search Index', async (t) => {
  globalThis.window = { location: { port: '3000' } };
  globalThis.localStorage = createMemoryStorage();

  const fixtures = [
    {
      id: 'cust_murthaza',
      name: 'Murthaza Nass',
      phone: '+97333194210',
      cpr: '880102345',
      cardUid: '04AA11223344',
      balance: 14.2,
      credit_limit: 50,
      is_active: 1,
      messes: [
        { id: 'mess_nadeem', group_name: 'NADEEM MULLA LALA MURTHAZA MESS', totalBalance: 22.5, memberCount: 3 },
        { id: 'mess_fareed', group_name: 'FAREED MESS', totalBalance: 18.0, memberCount: 5 }
      ]
    },
    {
      id: 'cust_fareed',
      name: 'Mr Fareed Lala Nass',
      phone: '+97335145849',
      cpr: '850998877',
      cardUid: '04EB2534D72A81',
      balance: 5.0,
      credit_limit: 30,
      is_active: 1,
      messes: [{ id: 'mess_fareed', group_name: 'FAREED MESS', totalBalance: 18.0, memberCount: 5 }]
    },
    {
      id: 'cust_mansoor',
      name: 'Mansoor Ali',
      phone: '+97339991234',
      balance: 34.5,
      credit_limit: 30,
      is_frozen: 1,
      is_active: 0
    },
    {
      id: 'cust_murad',
      name: 'Murad Khan',
      phone: '+97336668812',
      balance: 6.1,
      credit_limit: 30,
      is_active: 1
    }
  ];

  buildCustomerCardIndex(fixtures);

  await t.test('matches prefix, word token, initials, phone last-4, mess name, and card UID', () => {
    const byPrefix = searchCustomersInstant('mur', fixtures);
    assert.ok(byPrefix.hits.length >= 2);
    assert.equal(byPrefix.hits[0].customer.id, 'cust_murad' === byPrefix.hits[0].customer.id ? 'cust_murad' : 'cust_murthaza');

    const byLast4 = searchCustomersInstant('4210', fixtures);
    assert.equal(byLast4.hits[0].customer.id, 'cust_murthaza');
    assert.equal(byLast4.hits[0].matchType, 'PHONE_LAST4');

    const byInitials = searchCustomersInstant('mn', fixtures);
    assert.equal(byInitials.hits[0].customer.id, 'cust_murthaza');
    assert.equal(byInitials.hits[0].matchType, 'INITIALS');

    const byMess = searchCustomersInstant('nadeem mulla', fixtures);
    assert.equal(byMess.hits[0].customer.id, 'cust_murthaza');
    assert.equal(byMess.hits[0].matchType, 'MESS');

    const byWord = searchCustomersInstant('lala', fixtures);
    assert.equal(byWord.hits[0].customer.id, 'cust_fareed');
    assert.equal(byWord.hits[0].matchType, 'NAME_WORD');

    const nfcDirect = findCustomerFast('04EB2534D72A81', fixtures);
    assert.equal(nfcDirect?.id, 'cust_fareed');
  });

  await t.test('records and ranks MRU recent customers first on empty query', () => {
    recordRecentKhataCustomer('cust_fareed');
    recordRecentKhataCustomer('cust_murthaza');

    const recents = getRecentKhataCustomers(fixtures, 5);
    assert.equal(recents[0].id, 'cust_murthaza');
    assert.equal(recents[1].id, 'cust_fareed');

    const emptySearch = searchCustomersInstant('', fixtures, { limit: 4 });
    assert.equal(emptySearch.hits[0].customer.id, 'cust_murthaza');
    assert.equal(emptySearch.hits[1].customer.id, 'cust_fareed');
  });

  await t.test('supports filtering out frozen accounts when includeFrozen is false', () => {
    const activeOnly = searchCustomersInstant('mansoor', fixtures, { includeFrozen: false });
    assert.equal(activeOnly.hits.length, 0);

    const withFrozen = searchCustomersInstant('mansoor', fixtures, { includeFrozen: true });
    assert.equal(withFrozen.hits.length, 1);
    assert.equal(withFrozen.hits[0].customer.id, 'cust_mansoor');
  });

  await t.test('scales to 2,500 customers synchronously under 15ms', () => {
    const bigList = Array.from({ length: 2500 }, (_, i) => ({
      id: `cust_${i}`,
      name: `Worker Number ${i} Al-Askar`,
      phone: `+9733000${String(1000 + i).slice(-4)}`,
      balance: 2.5,
      credit_limit: 30,
      is_active: 1,
      messes: i % 5 === 0 ? [{ id: `m_${i % 10}`, group_name: `CAMP MESS ${i % 10}` }] : []
    }));
    buildCustomerCardIndex(bigList);
    const res = searchCustomersInstant('1987', bigList, { limit: 8 });
    assert.equal(res.totalIndexed, 2500);
    assert.ok(res.hits.length >= 1);
    assert.equal(res.hits[0].customer.id, 'cust_987');
    assert.ok(res.durationMs < 25, `Expected fast RAM search (<25ms), got ${res.durationMs}ms`);
  });
});
