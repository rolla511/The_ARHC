import { accounts, databasePool } from "../arhc-server.mjs";

try {
  const [command,...args] = process.argv.slice(2);
  await accounts.initialize();
  if (command === "cleanup") console.log(await accounts.purgeExpiredFreeAccounts());
  else if (command === "status") {
    const [username,status] = args;
    console.log(await accounts.setStanding(username,status));
  } else if (command === "plan") {
    const [role,period,value] = args;
    if (!["fan","artist"].includes(role) || !["week","month"].includes(period) || !/^\d{1,6}(\.\d{1,2})?$/.test(value || "") || Number(value) <= 0) throw Error("Usage: npm run accounts -- plan <fan|artist> <week|month> <USD amount>");
    const db = await databasePool();
    await db.query("UPDATE arhc_membership_plans SET amount=$3 WHERE role=$1 AND period=$2",[role,period,value]);
    console.log({role,period,amount:value,currency:"USD"});
  } else throw Error("Usage: npm run accounts -- <cleanup|status username good_standing|status username suspended|plan role period amount>");
} catch(error) {
  console.error(error.message);
  process.exitCode=1;
} finally {
  const db=await databasePool();
  if(db)await db.end();
}
