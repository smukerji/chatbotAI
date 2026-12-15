import { NextRequest, NextResponse } from "next/server";
import { requireUserId } from "@/app/_helpers/server/currentUser";
import clientPromise from "@/db";
import { ObjectId } from "mongodb";
import { apiHandler } from "@/app/_helpers/server/api/api-handler";
import { must } from "@/app/_helpers/server/must";

module.exports = apiHandler({
  POST: checkUserPaymentMethod,
  GET: getPlanDetails,
});

//ANCHOR - getting all plan details
async function getPlanDetails(req: NextRequest, res: NextResponse) {
  try {
    const db = (await clientPromise!).db();
    const collection = db.collection("plans");
    const cursor = await collection.find();
    const data = await cursor.toArray();

    /// close the cursor
    await cursor.close();
    return data;
  } catch (error) {
    return error;
  }
}
//ANCHOR - checking that user has payment-methodId or not
async function checkUserPaymentMethod(req: any, res: NextResponse) {
  // who is asking comes from the login, never from the request body
      const u_id = await requireUserId();
  const db = (await clientPromise!).db();
  const collection = db.collection("users");
  const user = must(await collection.findOne({ _id: new ObjectId(u_id) }), "User");
  const h = user.paymentId;

  //ANCHOR - check that paymentId available or not
  if (h != undefined) {
    return "success";
  } else {
    return { status: 500 };
  }
}
