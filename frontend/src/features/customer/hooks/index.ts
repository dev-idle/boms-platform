"use client";

import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { z } from "zod";
import { toast } from "sonner";

import { ROUTE } from "@/constants/routes";
import { ApiErrorCode, isApiError, userFacingErrorMessage } from "@/lib/errors";
import type { CatalogProduct } from "@/lib/schemas/catalog";
import { MESSAGE_REFUSED_TEXT, type MessageInput } from "@/lib/schemas/message";

import {
  addCartItem,
  applyCartDiscount,
  cancelOrder,
  capturePayment,
  checkoutCart,
  createReview,
  getCart,
  getOrder,
  getOrderMessages,
  getPickupRules,
  getPickupSlots,
  listOrderReviews,
  listSavedProducts,
  markGeneralMessagesRead,
  markOrderMessagesRead,
  postGeneralMessage,
  postOrderMessage,
  removeCartDiscount,
  removeCartItem,
  removeSavedProduct,
  rescheduleOrder,
  saveProduct,
  startPayment,
  updateCartItem,
} from "../api";
import {
  type AddCartItemInput,
  type ApplyCartDiscountInput,
  type CheckoutInput,
  type OrdersListFilterInput,
  type RescheduleInput,
  type ReviewInput,
  type SavedList,
  type SavedProduct,
  type UpdateCartItemInput,
} from "../schemas";
import { nextPickup, unreadOrderMessages } from "../lib/orders-glance";
import { customerQueryKeys, generalMessagesQueryOptions, ordersQueryOptions } from "./query-options";

type UseCartOptions = {
  /** Skip fetch when false — use on public chrome for guests (avoids 401 → login redirect). */
  enabled?: boolean;
};

export function useCart(options: UseCartOptions = {}) {
  const { enabled = true } = options;
  return useQuery({
    queryKey: customerQueryKeys.cart,
    queryFn: getCart,
    enabled,
  });
}

export function useAddCartItem() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: AddCartItemInput) => addCartItem(input),
    onSuccess: (cart) => {
      queryClient.setQueryData(customerQueryKeys.cart, cart);
      toast.success("Added to cart");
    },
  });
}

export function useUpdateCartItem(itemId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateCartItemInput) => updateCartItem(itemId, input),
    onSuccess: (cart) => {
      queryClient.setQueryData(customerQueryKeys.cart, cart);
    },
    onError: (error) => {
      toast.error(userFacingErrorMessage(error, "We could not change the quantity. Please try again."));
    },
  });
}

export function useRemoveCartItem() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (itemId: string) => removeCartItem(itemId),
    onSuccess: (cart) => {
      queryClient.setQueryData(customerQueryKeys.cart, cart);
      toast.success("Item removed");
    },
    onError: (error) => {
      toast.error(userFacingErrorMessage(error, "We could not remove the item. Please try again."));
    },
  });
}

/** Why the API refused a discount code, as the customer reads it. */
const DISCOUNT_REFUSALS: ReadonlyMap<string, string> = new Map([
  [ApiErrorCode.DiscountNotFound, "This code is not valid"],
  [ApiErrorCode.DiscountInactive, "This code is not valid"],
  [ApiErrorCode.DiscountNotStarted, "This code is not valid yet"],
  [ApiErrorCode.DiscountExpired, "This code has expired"],
  [ApiErrorCode.DiscountExhausted, "This code has been fully used"],
  [ApiErrorCode.DiscountMinOrderNotMet, "Your subtotal is below this code's minimum"],
  [ApiErrorCode.DiscountUsedUp, "You have already used this code"],
]);

export function useApplyCartDiscount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: ApplyCartDiscountInput) => applyCartDiscount(input),
    onSuccess: (cart) => {
      queryClient.setQueryData(customerQueryKeys.cart, cart);
      toast.success("Discount applied");
    },
    onError: (error) => {
      // A code the request's own length check refuses never reaches the API.
      if (error instanceof z.ZodError) {
        toast.error("Enter the full code");
        return;
      }
      const refusal = isApiError(error) ? DISCOUNT_REFUSALS.get(error.code) : undefined;
      toast.error(refusal ?? userFacingErrorMessage(error, "We could not apply the code. Please try again."));
    },
  });
}

export function useRemoveCartDiscount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: removeCartDiscount,
    onSuccess: (cart) => {
      queryClient.setQueryData(customerQueryKeys.cart, cart);
      toast.success("Discount removed");
    },
    onError: (error) => {
      toast.error(userFacingErrorMessage(error, "We could not remove the code. Please try again."));
    },
  });
}

const PICKUP_REFUSALS: ReadonlySet<string> = new Set([
  ApiErrorCode.PickupTooSoon,
  ApiErrorCode.PickupTooFar,
  ApiErrorCode.PickupClosedDay,
  ApiErrorCode.PickupSoldOut,
  ApiErrorCode.PickupOutsideHours,
  ApiErrorCode.PickupOffSlot,
  ApiErrorCode.PickupSlotFull,
  ApiErrorCode.PickupDayLimit,
]);

export function useCheckoutCart() {
  const queryClient = useQueryClient();
  const router = useRouter();
  // One key per order being placed: a retry after a lost answer gets back the
  // order the first attempt placed, instead of an empty cart.
  const checkoutKey = useRef(crypto.randomUUID());
  return useMutation({
    mutationFn: (input: CheckoutInput) => checkoutCart(input, checkoutKey.current),
    // Here, not in the caller: the order's realtime notice can empty the cart
    // and unmount the checkout panel before this answer arrives.
    onSuccess: (order) => {
      checkoutKey.current = crypto.randomUUID();
      queryClient.invalidateQueries({ queryKey: customerQueryKeys.cart });
      queryClient.invalidateQueries({ queryKey: customerQueryKeys.ordersRoot });
      toast.success("Order placed. Pay with PayPal to complete it.");
      router.push(ROUTE.orderDetail(order.id));
    },
    onError: (error) => {
      // The rules, the slots, or what the cart's items need (a manager may have
      // moved a category or changed a lead time) may be older than checkout's.
      if (isApiError(error) && PICKUP_REFUSALS.has(error.code)) {
        void queryClient.invalidateQueries({ queryKey: customerQueryKeys.pickupRules });
        void queryClient.invalidateQueries({ queryKey: customerQueryKeys.pickupSlotsRoot });
        void queryClient.invalidateQueries({ queryKey: customerQueryKeys.cart });
      }
      toast.error(
        isApiError(error) && error.code === ApiErrorCode.TermsNotAccepted
          ? "Our policies were just updated. Reload the page, then read and accept the current version."
          : isApiError(error) && error.code === ApiErrorCode.EmailNotVerified
            ? "Confirm your email address before placing an order. We sent you a link."
            : userFacingErrorMessage(error, "We could not place your order. Please try again."),
      );
    },
  });
}

const defaultOrdersFilter: OrdersListFilterInput = {
  page: 1,
  page_size: 20,
};

export function useOrders(input: OrdersListFilterInput = defaultOrdersFilter) {
  return useQuery({
    ...ordersQueryOptions(input),
    placeholderData: keepPreviousData,
  });
}

/**
 * What the header shows a signed-in customer about their orders: the next
 * pickup and the replies they have not read. It reads the first page of the
 * order list, the same cache the orders page opens on.
 */
export function useOrdersGlance(signedIn: boolean) {
  return useQuery({
    ...ordersQueryOptions(defaultOrdersFilter),
    enabled: signedIn,
    select: (result) => ({
      next: nextPickup(result.orders, new Date()),
      unread: unreadOrderMessages(result.orders),
    }),
  });
}

/** Sends the customer to PayPal to approve the order's payment. */
export function useStartPayment(orderId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => startPayment(orderId),
    onSuccess: (approveURL) => {
      window.location.assign(approveURL);
    },
    onError: (error) => {
      if (isApiError(error) && error.code === ApiErrorCode.OrderNotPayable) {
        void queryClient.invalidateQueries({ queryKey: customerQueryKeys.order(orderId) });
        toast.error("This order can no longer be paid");
        return;
      }
      toast.error("We could not open PayPal. Please try again.");
    },
  });
}

function useCapturePayment(orderId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => capturePayment(orderId),
    onSuccess: ({ status }) => {
      void queryClient.invalidateQueries({ queryKey: customerQueryKeys.order(orderId) });
      void queryClient.invalidateQueries({ queryKey: customerQueryKeys.ordersRoot });
      toast.success(
        status === "captured"
          ? "Payment received"
          : "PayPal is reviewing your payment. We will update your order as soon as it clears.",
      );
    },
    onError: (error) => {
      if (isApiError(error) && error.code === ApiErrorCode.OrderNotPayable) {
        // Back from PayPal after the time to pay ran out: nothing was taken.
        toast.error("This order can no longer be paid. Nothing was charged.");
        return;
      }
      toast.error(
        isApiError(error) && error.code === ApiErrorCode.PaymentNotCompleted
          ? "The payment was not completed. Try again, or choose another way to pay on PayPal."
          : "We could not confirm your payment. Reload the page to see where it stands.",
      );
    },
  });
}

/**
 * Captures the payment once when the customer comes back from approving it on
 * PayPal (`?paypal=approved`), and takes PayPal's parameters out of the
 * address bar so a reload does not capture again.
 */
export function usePayPalReturn(orderId: string) {
  const capture = useCapturePayment(orderId);
  const { mutate } = capture;
  // A second effect run (Strict Mode) finds the parameters already gone.
  const handled = useRef(false);

  useEffect(() => {
    if (handled.current) {
      return;
    }
    handled.current = true;
    if (new URLSearchParams(window.location.search).get("paypal") !== "approved") {
      return;
    }
    window.history.replaceState(null, "", window.location.pathname);
    mutate();
  }, [mutate]);

  return capture;
}

export function useOrder(id: string) {
  const isValidId = z.uuid().safeParse(id).success;
  return useQuery({
    queryKey: customerQueryKeys.order(id),
    queryFn: () => getOrder(id),
    enabled: isValidId,
    retry: false,
  });
}

/** A bakery day's pickup slots; refreshed live as orders take and free them. */
export function usePickupSlots(date: string) {
  return useQuery({
    queryKey: customerQueryKeys.pickupSlots(date),
    queryFn: () => getPickupSlots(date),
    enabled: date !== "",
    placeholderData: keepPreviousData,
  });
}

/** The pickup window checkout enforces; refreshed live when an admin edits it. */
export function usePickupRules() {
  return useQuery({
    queryKey: customerQueryKeys.pickupRules,
    queryFn: getPickupRules,
  });
}

/** Cancels the customer's order while the bakery has not started it. */
export function useCancelOrder(orderId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => cancelOrder(orderId),
    onSuccess: (order) => {
      void queryClient.invalidateQueries({ queryKey: customerQueryKeys.order(orderId) });
      void queryClient.invalidateQueries({ queryKey: customerQueryKeys.ordersRoot });
      toast.success(
        order.payment?.refund_requested_at
          ? "Order cancelled. Your refund is on its way to PayPal."
          : "Order cancelled",
      );
    },
    onError: (error) => {
      if (isApiError(error) && error.code === ApiErrorCode.InvalidOrderStatusTransition) {
        void queryClient.invalidateQueries({ queryKey: customerQueryKeys.order(orderId) });
        toast.error("We have started making this order, so it can no longer be cancelled");
        return;
      }
      if (isApiError(error) && error.code === ApiErrorCode.PaymentUnderReview) {
        void queryClient.invalidateQueries({ queryKey: customerQueryKeys.order(orderId) });
        toast.error("PayPal is still reviewing your payment. You can cancel once it clears.");
        return;
      }
      toast.error("We could not cancel the order. Please try again.");
    },
  });
}

/** Moves the pickup of the customer's order while the bakery has not started it. */
export function useRescheduleOrder(orderId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: RescheduleInput) => rescheduleOrder(orderId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: customerQueryKeys.order(orderId) });
      void queryClient.invalidateQueries({ queryKey: customerQueryKeys.ordersRoot });
      toast.success("Pickup time changed");
    },
    onError: (error) => {
      if (isApiError(error) && error.code === ApiErrorCode.InvalidOrderStatusTransition) {
        void queryClient.invalidateQueries({ queryKey: customerQueryKeys.order(orderId) });
        toast.error("We have started making this order, so its pickup time can no longer be changed");
        return;
      }
      // The rules or the slots may be older than the server's.
      if (isApiError(error) && PICKUP_REFUSALS.has(error.code)) {
        void queryClient.invalidateQueries({ queryKey: customerQueryKeys.pickupRules });
        void queryClient.invalidateQueries({ queryKey: customerQueryKeys.pickupSlotsRoot });
      }
      toast.error(userFacingErrorMessage(error, "We could not change the pickup time. Please try again."));
    },
  });
}

/**
 * The messages on the customer's order, the latest page first; each older
 * page starts before the oldest message loaded.
 */
export function useOrderMessages(orderId: string) {
  return useInfiniteQuery({
    queryKey: customerQueryKeys.messages(orderId),
    queryFn: ({ pageParam }) => getOrderMessages(orderId, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => (page.has_more ? page.messages[0]?.id : undefined),
    retry: false,
  });
}

/** Why a message to the counter was not sent, as the customer reads it. */
function toastMessageError(error: Error): void {
  if (isApiError(error) && error.isRateLimited()) {
    toast.error("You are sending messages quickly. Wait a moment, then try again.");
    return;
  }
  if (isApiError(error) && error.hasValidationDetails()) {
    toast.error(MESSAGE_REFUSED_TEXT);
    return;
  }
  toast.error(userFacingErrorMessage(error, "We could not send your message. Please try again."));
}

/** Writes the customer's message to the counter about their order. */
export function usePostOrderMessage(orderId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: MessageInput) => postOrderMessage(orderId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: customerQueryKeys.messages(orderId) });
    },
    onError: toastMessageError,
  });
}

/** Records that the customer read the counter's messages on their order. */
export function useMarkOrderMessagesRead(orderId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => markOrderMessagesRead(orderId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: customerQueryKeys.messages(orderId) });
      void queryClient.invalidateQueries({ queryKey: customerQueryKeys.ordersRoot });
    },
  });
}

/** The customer's general conversation with the counter. */
export function useGeneralMessages() {
  return useInfiniteQuery(generalMessagesQueryOptions());
}

/**
 * How many of the counter's replies in the general conversation a signed-in
 * customer has not read. It reads the conversation's own cache, so a reply
 * pushed, or read here or in another tab, changes it at once.
 */
export function useGeneralUnread(signedIn: boolean): number {
  const { data } = useInfiniteQuery({
    ...generalMessagesQueryOptions(),
    enabled: signedIn,
    select: (thread) => thread.pages[0]?.unread ?? 0,
  });
  // A disabled query still holds what it read: a session that ended shows none.
  return signedIn ? (data ?? 0) : 0;
}

/** Writes the customer's message to the counter in their general conversation. */
export function usePostGeneralMessage() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: MessageInput) => postGeneralMessage(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: customerQueryKeys.generalMessages });
    },
    onError: toastMessageError,
  });
}

/** Records that the customer read their general conversation. */
export function useMarkGeneralMessagesRead() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: markGeneralMessagesRead,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: customerQueryKeys.generalMessages });
    },
  });
}

/** The customer's reviews of the products on their order. */
export function useOrderReviews(orderId: string) {
  return useQuery({
    queryKey: customerQueryKeys.reviews(orderId),
    queryFn: () => listOrderReviews(orderId),
  });
}

/** Reviews a product the customer picked up on their order; the form places field errors itself. */
export function useCreateReview(orderId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: ReviewInput) => createReview(orderId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: customerQueryKeys.reviews(orderId) });
      toast.success("Thank you for your review");
    },
    onError: (error) => {
      if (isApiError(error) && error.code === ApiErrorCode.ReviewExists) {
        void queryClient.invalidateQueries({ queryKey: customerQueryKeys.reviews(orderId) });
        toast.error("You have already reviewed this product on this order.");
        return;
      }
      if (isApiError(error) && error.isRateLimited()) {
        toast.error("You are posting reviews quickly. Wait a while, then try again.");
        return;
      }
      if (isApiError(error) && error.hasValidationDetails()) {
        return;
      }
      toast.error(userFacingErrorMessage(error, "We could not post your review. Please try again."));
    },
  });
}

type UseSavedProductsOptions = {
  /** Skip the fetch when false — a guest has no lists to read. */
  enabled?: boolean;
};

/** Both of the customer's lists. */
export function useSavedProducts(options: UseSavedProductsOptions = {}) {
  const { enabled = true } = options;
  return useQuery({
    queryKey: customerQueryKeys.saved,
    queryFn: listSavedProducts,
    enabled,
  });
}

type ToggleSavedInput = {
  list: SavedList;
  product: CatalogProduct;
  /** Whether the product is on the list now, so the toggle takes it off. */
  onList: boolean;
};

/**
 * Puts a product on a list or takes it off. The list shows the change at once,
 * and only that change is undone if the API refuses it.
 */
export function useToggleSaved() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ list, product, onList }: ToggleSavedInput) =>
      onList ? removeSavedProduct(list, product.id) : saveProduct(list, product.id),
    onMutate: async ({ list, product, onList }) => {
      await queryClient.cancelQueries({ queryKey: customerQueryKeys.saved });
      const removed = queryClient
        .getQueryData<SavedProduct[]>(customerQueryKeys.saved)
        ?.find((item) => item.list === list && item.product.id === product.id);
      queryClient.setQueryData<SavedProduct[]>(customerQueryKeys.saved, (items = []) =>
        onList
          ? items.filter((item) => item.list !== list || item.product.id !== product.id)
          : [{ list, saved_at: new Date().toISOString(), product }, ...items],
      );
      return { removed };
    },
    onError: (error, { list, product, onList }, context) => {
      queryClient.setQueryData<SavedProduct[]>(customerQueryKeys.saved, (items = []) =>
        onList
          ? context?.removed
            ? [context.removed, ...items]
            : items
          : items.filter((item) => item.list !== list || item.product.id !== product.id),
      );
      toast.error(
        isApiError(error) && error.code === ApiErrorCode.SavedListFull
          ? "A saved list holds up to 100 products. Remove one to save another."
          : userFacingErrorMessage(error, "We could not update your saved list. Please try again."),
      );
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: customerQueryKeys.saved }),
  });
}

/** Puts a wishlist product in the cart and takes it off the wishlist. */
export function useMoveToCart() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (productId: string) => {
      const cart = await addCartItem({ product_id: productId, quantity: 1 });
      await removeSavedProduct("wishlist", productId);
      return cart;
    },
    onSuccess: (cart) => {
      queryClient.setQueryData(customerQueryKeys.cart, cart);
      toast.success("Moved to your cart");
    },
    onError: (error) => {
      // The product may be in the cart already, and only taking it off the wishlist failed.
      void queryClient.invalidateQueries({ queryKey: customerQueryKeys.cart });
      toast.error(userFacingErrorMessage(error, "We could not move it to your cart. Please try again."));
    },
    // Pending until the list is fresh, so a moved product cannot be moved twice.
    onSettled: () => queryClient.invalidateQueries({ queryKey: customerQueryKeys.saved }),
  });
}
