package discount_test

import (
	"errors"
	"testing"
	"time"

	domaindiscount "github.com/boms/backend/internal/domain/discount"
)

func TestComputeDiscountCents_percentCapsAtMax(t *testing.T) {
	t.Parallel()
	max := int64(200)
	code := &domaindiscount.Code{
		DiscountType:     domaindiscount.TypePercent,
		Value:            50,
		MaxDiscountCents: &max,
	}
	if got := domaindiscount.ComputeDiscountCents(code, 1000); got != 200 {
		t.Fatalf("ComputeDiscountCents() = %d, want 200", got)
	}
}

func TestComputeDiscountCents_percent(t *testing.T) {
	t.Parallel()
	code := &domaindiscount.Code{
		DiscountType: domaindiscount.TypePercent,
		Value:        10,
	}
	if got := domaindiscount.ComputeDiscountCents(code, 2500); got != 250 {
		t.Fatalf("ComputeDiscountCents() = %d, want 250", got)
	}
}

func TestComputeDiscountCents_fixedCapsAtSubtotal(t *testing.T) {
	t.Parallel()
	code := &domaindiscount.Code{
		DiscountType: domaindiscount.TypeFixedCents,
		Value:        500,
	}
	if got := domaindiscount.ComputeDiscountCents(code, 300); got != 300 {
		t.Fatalf("ComputeDiscountCents() = %d, want 300", got)
	}
}

func TestValidateRedeemable_window(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 6, 8, 12, 0, 0, 0, time.UTC)
	t.Run("not_started", func(t *testing.T) {
		t.Parallel()
		code := &domaindiscount.Code{IsActive: true, StartsAt: now.Add(time.Hour), EndsAt: now.Add(2 * time.Hour)}
		if err := domaindiscount.ValidateRedeemable(code, now, 500); !errors.Is(err, domaindiscount.ErrNotStarted) {
			t.Fatalf("ValidateRedeemable() = %v, want ErrNotStarted", err)
		}
	})
	t.Run("expired", func(t *testing.T) {
		t.Parallel()
		code := &domaindiscount.Code{IsActive: true, StartsAt: now.Add(-2 * time.Hour), EndsAt: now}
		if err := domaindiscount.ValidateRedeemable(code, now, 500); !errors.Is(err, domaindiscount.ErrExpired) {
			t.Fatalf("ValidateRedeemable() = %v, want ErrExpired", err)
		}
	})
}

func TestValidateRedeemable_minOrder(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 6, 8, 12, 0, 0, 0, time.UTC)
	min := int64(1000)
	code := &domaindiscount.Code{
		IsActive:      true,
		StartsAt:      now.Add(-time.Hour),
		EndsAt:        now.Add(time.Hour),
		MinOrderCents: &min,
	}
	if err := domaindiscount.ValidateRedeemable(code, now, 500); !errors.Is(err, domaindiscount.ErrMinOrderNotMet) {
		t.Fatalf("ValidateRedeemable() = %v, want ErrMinOrderNotMet", err)
	}
}
