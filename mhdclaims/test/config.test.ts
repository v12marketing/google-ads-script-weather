import { describe, expect, it } from 'vitest';
import { parseBoardConfig } from '../src/board-config.js';
import { loadConfig } from '../src/config.js';
import boardExample from '../config/board.example.json' with { type: 'json' };

const env = {
  PUBLIC_BASE_URL: 'https://claims.test',
  APP_SECRET: 'x'.repeat(40),
  WEBHOOK_SECRET: 'w'.repeat(20),
  MONDAY_API_TOKEN: 't',
  MONDAY_INTEGRATION_USER_ID: '1',
  HIGHLEVEL_API_TOKEN: 't',
  HIGHLEVEL_LOCATION_ID: 'loc',
  HIGHLEVEL_EMAIL_FROM: 'claims@claims.test',
  HIGHLEVEL_SETTLEMENT_TEMPLATE_ID: 'tmpl',
  HIGHLEVEL_USER_ID: 'user',
  ADMIN_PASSWORD_HASH: 'scrypt$a$b',
};

describe('claimant journey settings', () => {
  it('default to a 10 minute invitation delay, a 7 + 7 day no-reply close and the terms page on', () => {
    expect(loadConfig(env)).toMatchObject({
      INVITE_DELAY_MINUTES: 10,
      NO_RESPONSE_REMINDER_DAYS: 7,
      NO_RESPONSE_CLOSE_DAYS: 7,
      REQUIRE_TERMS_ACCEPTANCE: true,
    });
  });

  it('can be changed, the reminder switched off with 0, and the closing alone switched off with 0', () => {
    expect(
      loadConfig({ ...env, INVITE_DELAY_MINUTES: '30', NO_RESPONSE_REMINDER_DAYS: '0', NO_RESPONSE_CLOSE_DAYS: '3', REQUIRE_TERMS_ACCEPTANCE: 'false' }),
    ).toMatchObject({ INVITE_DELAY_MINUTES: 30, NO_RESPONSE_REMINDER_DAYS: 0, NO_RESPONSE_CLOSE_DAYS: 3, REQUIRE_TERMS_ACCEPTANCE: false });
    expect(loadConfig({ ...env, NO_RESPONSE_CLOSE_DAYS: '0' })).toMatchObject({ NO_RESPONSE_REMINDER_DAYS: 7, NO_RESPONSE_CLOSE_DAYS: 0 });
    expect(() => loadConfig({ ...env, NO_RESPONSE_CLOSE_DAYS: '-1' })).toThrow(/NO_RESPONSE_CLOSE_DAYS/);
    expect(() => loadConfig({ ...env, NO_RESPONSE_REMINDER_DAYS: '-1' })).toThrow(/NO_RESPONSE_REMINDER_DAYS/);
    expect(() => loadConfig({ ...env, REQUIRE_TERMS_ACCEPTANCE: 'yes' })).toThrow(/REQUIRE_TERMS_ACCEPTANCE/);
  });
});

describe('optional board columns', () => {
  it('are all optional, with defaults for the reply flag label and the form source', () => {
    const { client, damageType, estimates, adjuster, replyFlag, source, noContact, termsAccepted, ...launch } = boardExample.columns;
    const { replyFlagLabel: _label, ...rest } = boardExample;
    const cfg = parseBoardConfig({ ...rest, columns: launch, claimForm: { embedUrl: boardExample.claimForm.embedUrl } });
    expect(cfg.replyFlagLabel).toBe('New reply');
    expect(cfg.claimForm.sourceValue).toBe('Claim form');
    for (const key of ['client', 'damageType', 'estimates', 'adjuster', 'replyFlag', 'source', 'noContact', 'termsAccepted'] as const) {
      expect(cfg.columns[key], key).toBeUndefined();
    }
    // The example lists every one, with these key names.
    expect({ client, damageType, estimates, adjuster, replyFlag, source, noContact, termsAccepted }).toEqual({
      client: 'status_client',
      damageType: 'dropdown_damage_type',
      estimates: 'file_estimates',
      adjuster: 'person_adjuster',
      replyFlag: 'status_reply_flag',
      source: 'text_source',
      noContact: 'checkbox_no_contact',
      termsAccepted: 'date_terms_accepted',
    });
  });
});
