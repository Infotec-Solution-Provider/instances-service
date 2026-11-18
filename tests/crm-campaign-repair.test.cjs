const test = require("node:test");
const assert = require("node:assert/strict");
const { classifyMissingCampaign, classifyCampaignUpdate } = require("../dist/crm-campaign-repair/classification.js");

test("missing campaign uses global periods and Delphi's inclusive old boundary", () => {
	assert.equal(classifyMissingCampaign(null, 30, 90), "PROSPE");
	assert.equal(classifyMissingCampaign(31, 30, 90), "ATIVOS");
	assert.equal(classifyMissingCampaign(32, 30, 90), "INAT_R");
	assert.equal(classifyMissingCampaign(92, 30, 90), "INAT_R");
	assert.equal(classifyMissingCampaign(93, 30, 90), "INAT_A");
});

test("campaign update uses unit periods without the offset", () => {
	assert.equal(classifyCampaignUpdate(null, 30, 90), "PROSPE");
	assert.equal(classifyCampaignUpdate(29, 30, 90), "ATIVOS");
	assert.equal(classifyCampaignUpdate(30, 30, 90), "INAT_R");
	assert.equal(classifyCampaignUpdate(89, 30, 90), "INAT_R");
	assert.equal(classifyCampaignUpdate(90, 30, 90), "INAT_A");
});

test("invalid or ambiguous thresholds fail closed", () => {
	for (const classify of [classifyMissingCampaign, classifyCampaignUpdate]) {
		assert.throws(() => classify(1, 90, 30), RangeError);
		assert.throws(() => classify(1.5, 30, 90), RangeError);
		assert.throws(() => classify(1, -1, 90), RangeError);
	}
});
