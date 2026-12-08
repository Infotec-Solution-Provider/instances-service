const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHmac, randomUUID } = require("node:crypto");
const express = require("express");
const {
	createTenantTransactionsRouter,
} = require("../dist/controllers/tenant-transactions.controller");

test("manual attendance pins reads and writes to the reviewed homolog databases", async () => {
	const originalEnvironment = process.env.ADMIN_ENVIRONMENT;
	const key = "local-test-only-transaction-key-0123456789";
	const calls = [];
	const app = express();
	app.use(
		express.json(),
		createTenantTransactionsRouter(
			() => ({
				transaction: async (...args) => {
					calls.push(args);
					return { ok: true };
				},
			}),
			() => key,
		),
	);
	const server = await new Promise((resolve) => {
		const s = app.listen(0, "127.0.0.1", () => resolve(s));
	});
	try {
		const send = async (tenant, body) => {
			const path = `/api/instances/${tenant}/transactions`,
				timestamp = String(Date.now()),
				nonce = randomUUID(),
				json = JSON.stringify(body);
			const signature = createHmac("sha256", key)
				.update(`${timestamp}\n${nonce}\n${path}\n${json}`)
				.digest("hex");
			return fetch(`http://127.0.0.1:${server.address().port}${path}`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-tenant-timestamp": timestamp,
					"x-tenant-nonce": nonce,
					"x-tenant-signature": signature,
				},
				body: json,
			});
		};
		const write = {
			operation: "crm.attendance.manual",
			operationId: randomUUID(),
			actorId: 7,
			customerId: 3,
			campaignId: 2,
			resultId: 9,
			phone: "51999999999",
			observation: "Contato",
		};
		assert.equal((await send("homolog", write)).status, 200);
		assert.deepEqual(calls[0][4], {
			host: "127.0.0.1",
			port: 3306,
			database: "homolog-crm",
		});
		assert.equal(
			(
				await send("suprimaxxi", {
					operation: "crm.attendance.manual.read",
					action: "options",
					actorId: 7,
					customerId: 3,
				})
			).status,
			200,
		);
		assert.deepEqual(calls[1][4], {
			host: "127.0.0.1",
			port: 3306,
			database: "homolog-crm-suprimaxxi",
		});
		assert.equal((await send("other", write)).status, 403);
		assert.equal(calls.length, 2);

		const read = {
			operation: "crm.attendance.manual.read",
			action: "options",
			actorId: 7,
			customerId: 3,
		};
		process.env.ADMIN_ENVIRONMENT = "production";
		assert.equal((await send("infotec", read)).status, 403);
		assert.equal((await send("infotec", write)).status, 403);
		assert.equal(calls.length, 2);

		process.env.ADMIN_ENVIRONMENT = "homolog";
		assert.equal((await send("infotec", read)).status, 200);
		assert.equal((await send("infotec", write)).status, 200);
		assert.deepEqual(calls.slice(2).map(([instance, operation, , , destination]) =>
			[instance, operation, destination]), [
			["infotec", read.operation, { host: "127.0.0.1", port: 3306, database: "crm-sgr-infotec-prod" }],
			["infotec", write.operation, { host: "127.0.0.1", port: 3306, database: "crm-sgr-infotec-prod" }],
		]);
	} finally {
		if (originalEnvironment === undefined) delete process.env.ADMIN_ENVIRONMENT;
		else process.env.ADMIN_ENVIRONMENT = originalEnvironment;
		await new Promise((resolve, reject) =>
			server.close((error) => (error ? reject(error) : resolve())),
		);
	}
});
