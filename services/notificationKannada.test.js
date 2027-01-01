import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NotificationEventConfig } from './notificationEventConfig.js';
import { NotificationTemplateService } from './notificationTemplateService.js';

test('Kannada notifications preserve delivery, links and every dynamic field', () => {
    const fields = value => (value.match(/{{\w+}}/g) || []).sort();
    for (const [type, event] of Object.entries(NotificationEventConfig)) {
        assert.match(event.titleTemplate_kn, /[\u0c80-\u0cff]/, type);
        assert.deepEqual(fields(event.titleTemplate_kn), fields(event.titleTemplate), type);
        assert.deepEqual(fields(event.bodyTemplate_kn ?? event.bodyTemplate), fields(event.bodyTemplate), type);
        const params = Object.fromEntries([...event.requiredParams, ...fields(event.titleTemplate + event.bodyTemplate)
            .map(token => token.slice(2, -2))].map(key => [key, 'Data']));
        const result = NotificationTemplateService.render(type, params, 'kn');
        assert.equal(result.deepLink, event.deepLink);
        assert.equal(result.android.channelId, event.channelId);
        assert.doesNotMatch(result.title + result.body, /[\u0c00-\u0c7f]/);
    }
});

test('Kannada uses Kannada messages or the original, never the Telugu translation', () => {
    const render = (values, code) => NotificationTemplateService.render('DIARY_UPDATED', values, code).body;
    const values = { message: 'Read', message_te: 'చదవండి' };
    assert.match(render(values, 'kn'), /Read/);
    assert.match(render({ ...values, message_kn: 'ಓದಿ' }, 'kn'), /ಓದಿ/);
    assert.match(render(values, 'te'), /చదవండి/);
    assert.match(render(values, 'en'), /Read/);
});
