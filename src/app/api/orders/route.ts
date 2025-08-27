import { NextRequest, NextResponse } from "next/server";
import dbConnect from "@/lib/db";
import Order from "@/models/Order";
import Product from "@/models/Product";
import "@/models/User"; // Ensures User model is registered
import { getUserFromRequest } from "@/lib/auth";
import { createPaymentIntent } from "@/lib/stripe";
import { FilterQuery } from "mongoose"; // FIX: Import Mongoose FilterQuery type
import { IOrder } from "@/models/Order"; // FIX: Import the Order interface if available for better typing
import Stripe from "stripe"; // FIX: Import Stripe type for PaymentIntent

// GET /api/orders - Get user's orders with filtering and bifurcation
export async function GET(req: NextRequest) {
  try {
    await dbConnect();

    // 1. Get User and Role
    const user = getUserFromRequest(req);
    if (!user) {
      return NextResponse.json(
        { error: "Authentication required" },
        { status: 401 }
      );
    }
    const { userId, role } = user;

    // 2. Get All Query Parameters
    const { searchParams } = new URL(req.url);
    const page = parseInt(searchParams.get("page") || "1");
    const limit = parseInt(searchParams.get("limit") || "10");
    const skip = (page - 1) * limit;

    // Parameters for bifurcation
    const view = searchParams.get("view");

    // Parameters for filtering
    const status = searchParams.get("status");
    const paymentStatus = searchParams.get("paymentStatus");
    const dateRange = searchParams.get("dateRange");

    const query: FilterQuery<IOrder> = {};

    // 3. CORE LOGIC PART 1: Bifurcate based on the 'view' parameter for farmers
    if (role === "farmer" && view === "sales") {
      const userProducts = await Product.find({ farmer: userId }).select("_id");
      const productIds = userProducts.map((p) => p._id);
      query["items.product"] = { $in: productIds };
    } else {
      query.customer = userId;
    }

    // 4. CORE LOGIC PART 2: Apply filters to the query
    if (status) {
      query.status = status;
    }
    if (paymentStatus) {
      query.paymentStatus = paymentStatus;
    }
    if (dateRange) {
      const now = new Date();
      let startDate;

      switch (dateRange) {
        case "today":
          startDate = new Date(now.setHours(0, 0, 0, 0));
          break;
        case "week":
          const firstDayOfWeek = now.getDate() - now.getDay();
          startDate = new Date(now.setDate(firstDayOfWeek));
          startDate.setHours(0, 0, 0, 0);
          break;
        case "month":
          startDate = new Date(now.getFullYear(), now.getMonth(), 1);
          break;
        case "year":
          startDate = new Date(now.getFullYear(), 0, 1);
          break;
      }

      if (startDate) {
        query.createdAt = { $gte: startDate };
      }
    }

    // 5. Execute Query with the combined query object
    const orders = await Order.find(query)
      .populate("customer", "name email")
      .populate("items.product", "name price images")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);

    const total = await Order.countDocuments(query);

    return NextResponse.json({
      orders,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error: unknown) {
    console.error("Get orders error:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

// POST /api/orders - Create a new order (This function remains unchanged)
export async function POST(req: NextRequest) {
  try {
    await dbConnect();

    const user = getUserFromRequest(req);
    if (!user) {
      return NextResponse.json(
        { error: "Authentication required" },
        { status: 401 }
      );
    }

    const { items, shippingAddress, paymentMethod, notes } = await req.json();

    if (!items || !Array.isArray(items) || items.length === 0) {
      return NextResponse.json(
        { error: "Order must contain at least one item" },
        { status: 400 }
      );
    }

    if (!shippingAddress) {
      return NextResponse.json(
        { error: "Shipping address is required" },
        { status: 400 }
      );
    }

    const orderItems = [];
    let totalAmount = 0;

    for (const item of items) {
      const product = await Product.findById(item.product);
      if (!product) {
        return NextResponse.json(
          { error: `Product ${item.product} not found` },
          { status: 404 }
        );
      }
      if (product.quantity < item.quantity) {
        return NextResponse.json(
          { error: `Insufficient stock for ${product.name}` },
          { status: 400 }
        );
      }

      totalAmount += product.price * item.quantity;
      orderItems.push({
        product: product._id,
        quantity: item.quantity,
        price: product.price,
      });
    }

    const order = new Order({
      customer: user.userId,
      items: orderItems,
      totalAmount,
      shippingAddress,
      paymentMethod,
      notes,
    });

    await order.save();

    let paymentIntent: Stripe.PaymentIntent | null = null;

    if (paymentMethod === "stripe") {
      const orderIdForStripe = order._id.toString();
      paymentIntent = await createPaymentIntent(totalAmount, orderIdForStripe);
      order.stripePaymentIntentId = paymentIntent.id;
      await order.save();
    }

    await order.populate("customer", "name email");
    await order.populate("items.product", "name price images");

    return NextResponse.json({
      order,
      paymentIntent: paymentIntent
        ? { id: paymentIntent.id, clientSecret: paymentIntent.client_secret }
        : null,
      message: "Order created successfully",
    });
  } catch (error: unknown) {
    console.error("Create order error:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
