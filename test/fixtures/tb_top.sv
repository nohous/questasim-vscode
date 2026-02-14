module tb_top;
  logic clk;
  logic [7:0] counter;
  logic reset_n;

  initial begin
    clk = 0;
    forever #5 clk = ~clk;
  end

  initial begin
    reset_n = 0;
    counter = 8'h00;
    #20 reset_n = 1;
    #100;
    $display("Counter = %0d", counter);
    $finish;
  end

  always @(posedge clk) begin
    if (!reset_n)
      counter <= 8'h00;
    else
      counter <= counter + 1;
  end
endmodule
