(function (root, factory) {
    'use strict';

    const shipping = factory();
    if (typeof module === 'object' && module.exports) module.exports = shipping;
    else root.StoreShipping = shipping;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const TIME_ZONE = 'Asia/Ho_Chi_Minh';
    const PROFILES = {
        innerHcm: { standard: [2, 3], express: [1, 1] },
        hcm: { standard: [3, 4], express: [1, 2] },
        nearHcm: { standard: [3, 5], express: [1, 2] },
        nationwide: { standard: [4, 7], express: [1, 3] }
    };

    function normalizeLocation(value) {
        return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
            .toLowerCase().replace(/đ/g, 'd').replace(/\./g, ' ').replace(/\s+/g, ' ').trim();
    }

    function deliveryEstimate(address, method = 'standard', now = new Date()) {
        const location = normalizeLocation(address);
        const parts = location.split(',').map(part => part.trim());
        const province = parts[parts.length - 1];
        const district = parts.length > 1 ? parts[parts.length - 2] : location;
        const isHcm = /\b(?:ho chi minh|tp\s*hcm)\b/.test(province);
        const isInner = isHcm && /\b(?:quan (?:1|3|4|5|10)|binh thanh|phu nhuan)\b/.test(district);
        const isNear = /\b(?:binh duong|dong nai|long an|tay ninh|ba ria)\b/.test(province);
        const profile = PROFILES[isInner ? 'innerHcm' : isHcm ? 'hcm' : isNear ? 'nearHcm' : 'nationwide'];
        const [minDays, maxDays] = profile[method === 'express' ? 'express' : 'standard'];

        // Use the store's calendar date, including when the server runs in UTC.
        const calendar = new Intl.DateTimeFormat('en-US', {
            timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit'
        }).formatToParts(now);
        const value = type => Number(calendar.find(part => part.type === type).value);
        const dateAfter = days => new Date(Date.UTC(value('year'), value('month') - 1, value('day') + days))
            .toISOString().slice(0, 10);

        return { minDays, maxDays, from: dateAfter(minDays), to: dateAfter(maxDays) };
    }

    function formatDeliveryRange(from, to, options = {}) {
        const format = value => {
            const date = /^\d{4}-\d{2}-\d{2}$/.test(String(value))
                ? new Date(value + 'T12:00:00+07:00') : new Date(value);
            return date.toLocaleDateString('vi-VN', {
                weekday: 'short', day: '2-digit', month: '2-digit', ...options, timeZone: TIME_ZONE
            });
        };
        const start = format(from);
        const end = format(to);
        return start === end ? start : `${start} - ${end}`;
    }

    function formatDeliveryDays(minDays, maxDays) {
        return `${minDays === maxDays ? minDays : `${minDays}-${maxDays}`} ngày`;
    }

    return { normalizeLocation, deliveryEstimate, formatDeliveryRange, formatDeliveryDays };
});
